import type {
	LaunchRun,
	ProcessEvent,
	ProcessInstance,
	ProcessTurnRecord,
	TurnStartRecord,
	WorkerLease,
	WorkerStartupDiagnostic,
} from "@leitwerk-dev/domain";
import type {
	ProcessStartupSummary,
	StartupAttemptStepSummary,
	StartupAttemptSummary,
	StartupRecoverySummary,
} from "@leitwerk-dev/protocol";
import { completeLaunchWhenReady, failLaunchRun } from "./launch-pipeline.js";
import { pendingTurnWait } from "./process-engine/turn-wait-state.js";
import {
	automaticStartupRecovery,
	startupModelInput,
	startupRetryState,
} from "./startup-retry-policy.js";

export interface StartupEvidenceInput {
	process: ProcessInstance;
	turnStarts: readonly TurnStartRecord[];
	leases: readonly WorkerLease[];
	turnRecords: readonly ProcessTurnRecord[];
	events?: readonly ProcessEvent[];
}

export interface StartupEvidence {
	readiness?: { message: string | null };
	attempts: readonly StartupAttemptSummary[];
	currentAttempt: StartupAttemptSummary | null;
	/** Attempt corresponding to the initial process launch, unaffected by later-turn failures. */
	launchAttempt?: StartupAttemptSummary | null;
	authoritativeAttemptId: string | null;
	recovery: StartupRecoverySummary | null;
}

export type LaunchTitleState =
	| { status: "pending" }
	| { status: "completed" | "skipped" }
	| { status: "failed"; safeSummary?: string };

const STARTUP_STEP_LABELS = {
	start_worker: "Request worker",
	connect_worker: "Start worker",
	prepare_workspace: "Prepare runtime",
	start_first_turn: "Start first turn",
} as const;

function validObservedAt(value: string | null | undefined, notBefore: string): string | null {
	if (!value) return null;
	const time = Date.parse(value);
	return Number.isFinite(time) && time >= Date.parse(notBefore) ? value : null;
}

/** Format a secret-free, operator-readable technical detail line from a startup diagnostic. */
export function formatStartupDiagnosticDetail(diagnostic: WorkerStartupDiagnostic): string {
	const parts: string[] = [`phase=${diagnostic.phase}`];
	if (diagnostic.providerReason) parts.push(`reason=${diagnostic.providerReason}`);
	if (diagnostic.exceptionClass) parts.push(`exception=${diagnostic.exceptionClass}`);
	parts.push(`retryable=${diagnostic.retryable}`);
	if (diagnostic.correlationId) parts.push(`correlationId=${diagnostic.correlationId}`);
	if (diagnostic.podPhase) parts.push(`podPhase=${diagnostic.podPhase}`);
	if (diagnostic.pvcPhase) parts.push(`pvcPhase=${diagnostic.pvcPhase}`);
	if (diagnostic.podConditions?.length) {
		const conditions = diagnostic.podConditions
			.filter((condition) => condition.status === "False" || condition.reason)
			.slice(0, 3)
			.map(
				(condition) =>
					`${condition.type}=${condition.status}${condition.reason ? `(${condition.reason})` : ""}`,
			);
		if (conditions.length > 0) parts.push(`conditions=[${conditions.join(", ")}]`);
	}
	if (diagnostic.containerStates?.length) {
		const states = diagnostic.containerStates.slice(0, 3).map((state) => {
			const code =
				state.exitCode !== undefined && state.exitCode !== null ? `:exit=${state.exitCode}` : "";
			return `${state.containerName}:${state.state}${state.reason ? `(${state.reason})` : ""}${code}`;
		});
		if (states.length > 0) parts.push(`containers=[${states.join(", ")}]`);
	}
	if (diagnostic.kubernetesEvents?.length) {
		const events = diagnostic.kubernetesEvents.slice(0, 4).map((event) => {
			const prefix = event.involvedKind === "PersistentVolumeClaim" ? "PVC/" : "";
			const count = event.count && event.count > 1 ? `x${event.count}` : "";
			return `${prefix}${event.reason}${count}`;
		});
		if (events.length > 0) parts.push(`events=[${events.join(", ")}]`);
	}
	return parts.join(" · ");
}

export function buildStartupRecovery(
	process: ProcessInstance,
	turnStartsById: ReadonlyMap<string, TurnStartRecord>,
	events: readonly ProcessEvent[] = [],
): StartupRecoverySummary | null {
	if (process.lifecycleStatus !== "error" || process.currentExecution?.kind !== "worker_start")
		return null;
	const start = turnStartsById.get(process.currentExecution.id);
	if (
		!start ||
		(start.state.kind !== "preparation_failed" && start.state.kind !== "bootstrap_failed")
	)
		return null;
	const model = startupModelInput(start.state);
	const diagnostic = start.state.kind === "bootstrap_failed" ? start.state.diagnostic : undefined;
	return {
		automaticRetry: automaticStartupRecovery(
			start,
			startupRetryState(start, [...turnStartsById.values()], events),
		),
		startRecordId: start.id,
		...(start.turnId ? { turnId: start.turnId } : {}),
		kind: start.state.kind,
		action: start.state.kind === "bootstrap_failed" ? "retry_startup" : "choose_model",
		defaultModelProfileId: model.requestedModelProfileId,
		providerOptions: { ...model.providerOptions },
		title:
			start.state.kind === "bootstrap_failed"
				? "Worker startup failed"
				: "Model preparation failed",
		summary: diagnostic?.summary || start.state.safeSummary,
		...(diagnostic
			? {
					technicalDetail: formatStartupDiagnosticDetail(diagnostic),
					diagnostic,
				}
			: {}),
	};
}

function selectRetainedStartupStarts(
	orderedStarts: readonly TurnStartRecord[],
	firstAcceptedIndex: number,
): { startupStarts: TurnStartRecord[]; initialLaunchIds: Set<string> } {
	if (firstAcceptedIndex < 0) {
		return {
			startupStarts: [...orderedStarts],
			initialLaunchIds: new Set(orderedStarts.map((start) => start.id)),
		};
	}
	const includedIds = new Set<string>();
	const initialLaunchIds = new Set<string>();
	for (let i = 0; i <= firstAcceptedIndex; i += 1) {
		const id = orderedStarts[i]?.id;
		if (id) {
			includedIds.add(id);
			initialLaunchIds.add(id);
		}
	}
	let episode: TurnStartRecord[] = [];
	const flushEpisode = () => {
		if (
			episode.some(
				(start) =>
					start.state.kind === "bootstrap_failed" || start.state.kind === "preparation_failed",
			)
		) {
			for (const start of episode) includedIds.add(start.id);
		}
		episode = [];
	};
	for (let i = firstAcceptedIndex + 1; i < orderedStarts.length; i += 1) {
		const candidate = orderedStarts[i];
		if (!candidate) continue;
		if (episode.length > 0 && episode[0]?.turnId !== candidate.turnId) {
			flushEpisode();
		}
		episode.push(candidate);
		if (candidate.state.kind === "accepted") {
			flushEpisode();
		}
	}
	flushEpisode();
	return {
		startupStarts: orderedStarts.filter((start) => includedIds.has(start.id)),
		initialLaunchIds,
	};
}

/** Interprets startup exclusively from durable process, start, lease, and turn evidence. */
export function buildStartupEvidence(input: StartupEvidenceInput): StartupEvidence {
	const orderedStarts = [...input.turnStarts].sort(
		(left, right) =>
			left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
	);
	const turnStartsById = new Map(orderedStarts.map((start) => [start.id, start]));
	const leasesByStartRecordId = new Map(
		input.leases
			.filter((lease) => lease.turnStartRecordId)
			.map((lease) => [lease.turnStartRecordId as string, lease]),
	);
	const leasesById = new Map(input.leases.map((lease) => [lease.id, lease]));
	const turnRecordsById = new Map(input.turnRecords.map((record) => [record.id, record]));
	const firstAcceptedIndex = orderedStarts.findIndex((start) => start.state.kind === "accepted");
	const currentStartId =
		input.process.currentExecution?.kind === "worker_start"
			? input.process.currentExecution.id
			: null;
	const { startupStarts, initialLaunchIds } = selectRetainedStartupStarts(
		orderedStarts,
		firstAcceptedIndex,
	);
	const firstAcceptedStartId =
		firstAcceptedIndex >= 0 ? (orderedStarts[firstAcceptedIndex]?.id ?? null) : null;
	const attempts: StartupAttemptSummary[] = startupStarts.map((start, index) => {
		const stateLeaseId =
			start.state.kind === "accepted"
				? start.state.acceptedWorkerLeaseId
				: start.state.kind === "bootstrap_failed"
					? start.state.failedWorkerLeaseId
					: null;
		const lease =
			(stateLeaseId ? leasesById.get(stateLeaseId) : null) ??
			leasesByStartRecordId.get(start.id) ??
			null;
		const connectedAt = lease
			? validObservedAt(lease.connectedAt ?? lease.bootstrapReceipt?.readyAt, lease.startedAt)
			: null;
		const workspaceAt = lease
			? validObservedAt(
					lease.workspacePreparationStartedAt ?? lease.bootstrapReceipt?.readyAt,
					connectedAt ?? lease.startedAt,
				)
			: null;
		const readyAt = lease
			? validObservedAt(
					lease.readyAt ?? lease.bootstrapReceipt?.readyAt,
					workspaceAt ?? lease.startedAt,
				)
			: null;
		const acceptedState = start.state.kind === "accepted" ? start.state : null;
		const acceptedTurnCandidate = acceptedState
			? turnRecordsById.get(acceptedState.turnRecordId)
			: undefined;
		const acceptedTurn =
			acceptedTurnCandidate &&
			acceptedTurnCandidate.turnStartRecordId === start.id &&
			acceptedTurnCandidate.acceptedWorkerLeaseId === acceptedState?.acceptedWorkerLeaseId
				? acceptedTurnCandidate
				: null;
		const firstTurnAt =
			acceptedTurn && readyAt ? validObservedAt(acceptedTurn.startedAt, readyAt) : null;
		const succeeded = Boolean(lease && readyAt && firstTurnAt && start.state.kind === "accepted");
		const failed =
			start.state.kind === "preparation_failed" || start.state.kind === "bootstrap_failed";
		const status: StartupAttemptSummary["status"] = succeeded
			? "succeeded"
			: failed
				? "failed"
				: start.state.kind === "superseded" ||
						input.process.lifecycleStatus === "aborted" ||
						input.process.lifecycleStatus === "completed" ||
						(start.id !== currentStartId && index < startupStarts.length - 1)
					? "superseded"
					: "starting";
		const queued =
			status === "starting" &&
			!lease &&
			input.events?.some(
				(event) =>
					event.eventType === "worker_capacity_queued" && event.data.startRecordId === start.id,
			);
		const queueSummary =
			"Waiting for worker capacity; starts automatically when a slot is available.";
		const failedStepId: StartupAttemptStepSummary["id"] = !lease
			? "start_worker"
			: !connectedAt
				? "connect_worker"
				: !readyAt
					? "prepare_workspace"
					: "start_first_turn";
		const phases = [
			["start_worker", queued ? queueSummary : "Resolve the turn and request its worker."],
			["connect_worker", "Allocate storage, schedule and start the worker, then connect."],
			["prepare_workspace", "Prepare the workspace, tools and model provider."],
			["start_first_turn", "Accept the turn and hand it to the worker."],
		] as const;
		const allocatedAt = lease?.startedAt ?? null;
		const boundaries = [
			start.createdAt,
			allocatedAt,
			lease?.connectedAt ?? null,
			readyAt,
			firstTurnAt,
		];
		const observations = [allocatedAt, connectedAt, readyAt, firstTurnAt];
		const stoppedAt =
			failed || start.state.kind === "superseded"
				? start.updatedAt
				: status === "superseded"
					? (startupStarts[index + 1]?.createdAt ??
						input.process.closedAt ??
						input.process.updatedAt ??
						start.updatedAt)
					: null;
		const steps = phases.map(
			([id, detail], phase): StartupAttemptStepSummary => ({
				id,
				label:
					queued && id === "start_worker" ? "Waiting for worker capacity" : STARTUP_STEP_LABELS[id],
				status: (phase === 0 ? Boolean(lease) : Boolean(observations[phase]))
					? "completed"
					: status === "superseded"
						? "superseded"
						: failed && id === failedStepId
							? "failed"
							: id === failedStepId && status === "starting"
								? "in_progress"
								: "pending",
				occurredAt: observations[phase] ?? null,
				startedAt: boundaries[phase] ?? null,
				endedAt: boundaries[phase + 1] ?? (id === failedStepId ? stoppedAt : null),
				detail,
			}),
		);
		const diagnostic = start.state.kind === "bootstrap_failed" ? start.state.diagnostic : undefined;
		return {
			startRecordId: start.id,
			...(start.turnId ? { turnId: start.turnId } : {}),
			workerLeaseId: lease?.id ?? null,
			status,
			startedAt: start.createdAt,
			readyAt,
			durationMs:
				lease && readyAt ? Math.max(0, Date.parse(readyAt) - Date.parse(start.createdAt)) : null,
			summary:
				start.state.kind === "preparation_failed" || start.state.kind === "bootstrap_failed"
					? diagnostic?.summary || start.state.safeSummary
					: queued
						? queueSummary
						: null,
			recoveredByStartRecordId: null,
			steps,
			...(diagnostic ? { diagnostic } : {}),
		};
	});
	// Resolve recovery per episode on the same turn so post-first-turn failures
	// retain independent failure/recovery links without affecting the initial launch.
	const recoveredAttempts = attempts.map((attempt, index) => {
		if (attempt.status !== "failed") return attempt;
		let recovering: StartupAttemptSummary | undefined;
		for (let nextIndex = index + 1; nextIndex < attempts.length; nextIndex += 1) {
			const candidate = attempts[nextIndex];
			if (!candidate) continue;
			if (candidate.turnId !== attempt.turnId) break;
			if (candidate.status === "succeeded") {
				recovering = candidate;
				break;
			}
		}
		return recovering
			? {
					...attempt,
					status: "recovered" as const,
					recoveredByStartRecordId: recovering.startRecordId,
				}
			: attempt;
	});
	const authoritative = firstAcceptedStartId
		? recoveredAttempts.find(
				(attempt) =>
					attempt.startRecordId === firstAcceptedStartId && attempt.status === "succeeded",
			)
		: undefined;
	const launchAttempt =
		authoritative ??
		[...recoveredAttempts]
			.reverse()
			.find((attempt) => initialLaunchIds.has(attempt.startRecordId)) ??
		null;
	const currentAttempt =
		(currentStartId
			? recoveredAttempts.find((attempt) => attempt.startRecordId === currentStartId)
			: undefined) ??
		recoveredAttempts.at(-1) ??
		null;
	return {
		attempts: recoveredAttempts,
		...(pendingTurnWait(input.process)?.initialSelection
			? { readiness: { message: pendingTurnWait(input.process)?.message ?? null } }
			: {}),
		currentAttempt,
		launchAttempt,
		authoritativeAttemptId: authoritative?.startRecordId ?? null,
		recovery: buildStartupRecovery(input.process, turnStartsById, input.events),
	};
}

export function presentProcessStartupSummary(evidence: StartupEvidence): ProcessStartupSummary {
	return {
		authoritativeAttemptId: evidence.authoritativeAttemptId,
		attempts: [...evidence.attempts],
		recovery: evidence.recovery,
	};
}

function projectStep(
	run: LaunchRun,
	id: string,
	status: "pending" | "in_progress" | "completed" | "failed" | "skipped",
	occurredAt: string | null,
	safeSummary?: string,
): LaunchRun {
	return {
		...run,
		steps: run.steps.map((step) => {
			if (step.id !== id) return step;
			const {
				startedAt: previousStartedAt,
				completedAt: previousCompletedAt,
				safeSummary: _previousSafeSummary,
				...base
			} = step;
			const terminal = status === "completed" || status === "failed" || status === "skipped";
			return {
				...base,
				status,
				...(status !== "pending"
					? { startedAt: occurredAt ?? previousStartedAt ?? run.updatedAt ?? run.createdAt }
					: {}),
				...(terminal
					? { completedAt: occurredAt ?? previousCompletedAt ?? run.updatedAt ?? run.createdAt }
					: {}),
				...(safeSummary ? { safeSummary } : {}),
			};
		}),
	};
}

/** Projects a launch checklist from canonical durable evidence, never from an incoming worker event. */
export function projectLaunchRunStartup(
	run: LaunchRun,
	evidence: StartupEvidence,
	titleState: LaunchTitleState,
): LaunchRun {
	if (run.status === "cancelled" || run.status === "completed") return run;
	const wasFailed = run.status === "failed";
	let next = run;
	const attempt =
		evidence.launchAttempt !== undefined ? evidence.launchAttempt : evidence.currentAttempt;
	if (!wasFailed) {
		next = {
			...next,
			steps: next.steps.map((item) => {
				if (!Object.hasOwn(STARTUP_STEP_LABELS, item.id)) return item;
				const phase = attempt?.steps.find((candidate) => candidate.id === item.id);
				if (!phase && item.status === "skipped") return item;
				const { startedAt: _start, completedAt: _end, safeSummary: _summary, ...rest } = item;
				const status = !phase || phase.status === "superseded" ? "pending" : phase.status;
				const safeSummary =
					status === "failed"
						? (attempt?.summary ??
							"Worker startup stopped before completion. Retry startup from the process page.")
						: item.id === "start_worker"
							? attempt?.summary
							: undefined;
				return {
					...rest,
					status,
					label: phase?.label ?? item.label,
					...(phase?.startedAt ? { startedAt: phase.startedAt } : {}),
					...(phase?.endedAt ? { completedAt: phase.endedAt } : {}),
					...(phase && safeSummary ? { safeSummary } : {}),
				};
			}),
		};
		const failedStep = attempt?.steps.find((step) => step.status === "failed");
		if (!attempt && evidence.readiness) {
			next = {
				...next,
				steps: next.steps.map((step) =>
					step.id === "start_worker"
						? {
								...step,
								status: "pending",
								label: "Waiting for startup prerequisites",
								safeSummary: evidence.readiness?.message ?? "Checking startup prerequisites…",
							}
						: step,
				),
			};
		}
		if (failedStep) {
			next = failLaunchRun(
				next,
				failedStep.id,
				attempt?.summary ??
					"Worker startup stopped before completion. Retry startup from the process page.",
			);
		}
	}
	const projectedTitleStatus = titleState.status === "pending" ? "in_progress" : titleState.status;
	next = projectStep(
		next,
		"choose_title",
		projectedTitleStatus,
		null,
		titleState.status === "failed" ? titleState.safeSummary : undefined,
	);
	if (wasFailed || next.status === "failed") {
		return { ...next, status: "failed", completedAt: run.completedAt ?? next.completedAt };
	}
	return completeLaunchWhenReady({
		...next,
		status: attempt ? "starting" : "process_created",
	});
}

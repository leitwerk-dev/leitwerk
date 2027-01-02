import { isDeepStrictEqual } from "node:util";
import {
	type Actor,
	type AutomaticStartupRecoverySummary,
	type StartupRetryState,
	SYSTEM_ACTOR,
	type TurnStartRecord,
	type TurnStartRecordState,
} from "@leitwerk-dev/domain";
import type { ProcessObservationGuard } from "@leitwerk-dev/process-sdk";
import { generateId } from "../../db/repo-helpers.js";
import { initialLaunchSteps } from "../../launch-pipeline.js";
import {
	automaticStartupRecovery,
	capturedModelSelection,
	startupModelInput,
	startupRetryState,
} from "../../startup-retry-policy.js";
import { accept, modelOverrideMetadata, type OperationSpec, reject } from "../decision.js";
import { type DecisionMetadata, Mutation } from "../mutation.js";
import type { DecideContext } from "../types.js";
import { observationSuperseded } from "./process-observation.js";

interface StartupTarget {
	instanceId: string;
	startRecordId: string;
}

type FailedStart = TurnStartRecord & {
	state: Extract<TurnStartRecordState, { kind: "preparation_failed" | "bootstrap_failed" }>;
};

function currentFailedStart({ process, deps }: DecideContext, id: string) {
	if (
		process.lifecycleStatus !== "error" ||
		process.currentExecution?.kind !== "worker_start" ||
		process.currentExecution.id !== id
	)
		return reject("stale_turn_start", "Startup retry target is no longer current");
	const start = deps.turnStarts.getById(id);
	if (
		!start ||
		(start.state.kind !== "preparation_failed" && start.state.kind !== "bootstrap_failed")
	)
		return reject("retry_target_missing", "Startup retry requires a failed current start");
	return { ok: true as const, failed: { ...start, state: start.state } };
}

// A prepared bootstrap retry can park on model readiness before the next worker starts.
function automaticRetryInput({ deps }: DecideContext, failed: FailedStart, episodeId: string) {
	const { state } = failed;
	if (state.kind !== "preparation_failed" || episodeId === failed.id) return state;
	const original = deps.turnStarts.getById(episodeId);
	if (
		original?.instanceId === failed.instanceId &&
		original.turnId === failed.turnId &&
		isDeepStrictEqual(original.iteration, failed.iteration) &&
		original.state.kind === "bootstrap_failed" &&
		original.state.start.kind === "llm" &&
		isDeepStrictEqual(capturedModelSelection(original.state), capturedModelSelection(state))
	)
		return original.state;
	return state;
}

/** A replacement is a reservation, never an attempt. */
function reserveRetry(
	mutation: Mutation,
	failed: FailedStart,
	options: {
		actor?: Actor;
		launchRunId?: string;
		automaticRetry?: StartupRetryState;
		previous?: FailedStart["state"];
	},
) {
	const { actor = SYSTEM_ACTOR, automaticRetry, previous = failed.state, launchRunId } = options;
	const id = generateId("tsr");
	// Operator retries validate current inputs; the old failure stays on its record.
	let state: TurnStartRecordState;
	if (
		previous.kind === "bootstrap_failed" &&
		(automaticRetry || previous.start.kind === "automatic")
	) {
		state = { kind: "starting", start: previous.start, automaticRetry };
	} else {
		state = {
			kind: "preparation_failed",
			...startupModelInput(previous),
			code: "model_required",
			safeSummary: "LLM start requires retry preparation",
			automaticRetry,
		};
	}

	if (state.kind === "starting") mutation.worker = { kind: "restart_worker" };
	mutation.start = {
		id,
		instanceId: failed.instanceId,
		turnId: failed.turnId,
		turnType: failed.turnType,
		proposedTurnRecordId: generateId("trn"),
		startKind: "startup_retry",
		recoveryTurnRecordId: failed.recoveryTurnRecordId,
		continuation: failed.continuation,
		state,
		iteration: failed.iteration ?? null,
	};
	mutation.patch.currentExecution = { kind: "worker_start", id };
	mutation.patch.lifecycleStatus = state.kind === "starting" ? "active" : "error";
	mutation.event(
		{
			eventType: "startup_retry_scheduled",
			level: "info",
			message: "Startup retry scheduled",
			data: {
				previousStartRecordId: failed.id,
				startRecordId: id,
				...(launchRunId ? { launchRunId } : {}),
				state: state.kind,
				retrySource: automaticRetry ? "automatic" : "manual",
			},
		},
		actor,
	);

	return { startRecordId: id };
}

export const RetryStartup: OperationSpec<
	StartupTarget & DecisionMetadata & { actor?: Actor; checklist?: true },
	{ startRecordId: string; launchRunId?: string }
> = {
	kind: "retry_startup",
	admission: "new_turn",
	decide(ctx, input) {
		const target = currentFailedStart(ctx, input.startRecordId);
		if (!target.ok) return target;
		const mutation = new Mutation(ctx.process);
		const launchRunId = input.checklist ? generateId("lnr") : undefined;
		const data = reserveRetry(mutation, target.failed, { actor: input.actor, launchRunId });
		if (launchRunId) {
			const instanceId = ctx.instanceId;
			mutation.write(({ repos }) => {
				repos.launchRuns.create({
					origin: "startup_retry",
					launcherId: null,
					retry: { id: launchRunId, instanceId },
					steps: initialLaunchSteps("startup_retry"),
				});
			});
			mutation.broadcasts.push({
				type: "launch.updated",
				instanceId,
				payload: { launchRunId, instanceId },
			});
		}
		return accept({
			mutation,
			data: { ...data, launchRunId },
			metadata: modelOverrideMetadata(input),
		});
	},
};

export const AutomaticRetryStartup: OperationSpec<
	StartupTarget & {
		availabilityCause?: "availability_transition" | "startup_reconciliation";
		observation?: ProcessObservationGuard;
	},
	AutomaticStartupRecoverySummary
> = {
	kind: "automatic_retry_startup",
	admission: "new_turn",
	decide(ctx, input) {
		if (input.observation && observationSuperseded(ctx, input.observation))
			return reject("observation_superseded", "The observation expired or the process changed");
		const target = currentFailedStart(ctx, input.startRecordId);
		if (!target.ok) return target;
		const { failed: start } = target;
		const mutation = new Mutation(ctx.process);
		const retry =
			start.state.automaticRetry ??
			startupRetryState(
				start,
				ctx.deps.turnStarts.listByInstance(ctx.process.id),
				ctx.deps.events.listByInstanceEventTypes(ctx.process.id, ["startup_retry_scheduled"], -1),
			);
		let modelRestored = false;
		if (input.availabilityCause && start.state.kind === "preparation_failed") {
			const evaluation = ctx.deps.processModelPolicy.evaluate({
				kind: "preparation_recovery",
				cause: input.availabilityCause,
				process: ctx.process,
				currentStart: start,
				availability: ctx.deps.getModelAvailabilitySnapshot(),
			});
			modelRestored = evaluation.ok && evaluation.selection !== null;
		}
		const summary = automaticStartupRecovery(start, retry, Date.now(), modelRestored);
		if (summary.status !== "ready") {
			if (start.state.automaticRetry && retry.nextRetryAt === summary.nextRetryAt)
				return accept({ data: summary });
			const metadata = { ...retry, nextRetryAt: summary.nextRetryAt };

			mutation.write((tx) => {
				tx.changeStart({
					id: start.id,
					expectedKind: start.state.kind,
					state: { ...start.state, automaticRetry: metadata },
				});
			});
			// Refresh the recovery projection only when retained metadata changes.
			mutation.patch.currentExecution = ctx.process.currentExecution;
			mutation.refreshExecution = true;
			return accept({ data: summary, mutation });
		}

		reserveRetry(mutation, start, {
			automaticRetry: { ...retry, starts: retry.starts + 1, nextRetryAt: null },
			previous: automaticRetryInput(ctx, start, retry.episodeStartRecordId),
		});
		mutation.observedRetry = input.observation;
		return accept({
			mutation,
			data: {
				...summary,
				starts: retry.starts + 1,
				status: "retried",
				nextRetryAt: null,
				reason: "Worker startup retry requested.",
			},
		});
	},
};

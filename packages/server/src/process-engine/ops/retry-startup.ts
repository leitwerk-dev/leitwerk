import { isDeepStrictEqual } from "node:util";
import {
	type Actor,
	type AutomaticStartupRecoverySummary,
	type StartupRetryState,
	SYSTEM_ACTOR,
	type TurnStartRecord,
	type TurnStartRecordState,
} from "@leitwerk-dev/domain";
import { generateId } from "../../db/repo-helpers.js";
import { automaticStartupRecovery, startupRetryState } from "../../startup-retry-policy.js";
import { accept, modelOverrideMetadata, type OperationSpec, reject } from "../decision.js";
import { type DecisionMetadata, Mutation } from "../mutation.js";
import type { DecideContext } from "../types.js";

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
		original.state.start.model.profileId === state.requestedModelProfileId &&
		isDeepStrictEqual(original.state.start.modelSelectionProvenance, state.modelSelectionProvenance)
	)
		return original.state;
	return state;
}

/** A replacement is a reservation, never an attempt. */
function reserveRetry(
	mutation: Mutation,
	failed: FailedStart,
	actor: Actor = SYSTEM_ACTOR,
	automaticRetry?: StartupRetryState,
	previous = failed.state,
) {
	const id = generateId("tsr");
	// Operator retries validate current inputs; the old failure stays on its record.
	const preparation = {
		code: "model_required" as const,
		safeSummary: "LLM start requires retry preparation",
	};
	const state: TurnStartRecordState =
		previous.kind === "preparation_failed"
			? { ...previous, ...preparation }
			: automaticRetry || previous.start.kind === "automatic"
				? { kind: "starting", start: previous.start }
				: {
						kind: "preparation_failed",
						requestedModelProfileId: previous.start.model.profileId,
						providerOptions: { ...previous.start.providerOptions },
						modelSelectionProvenance: previous.start.modelSelectionProvenance,
						...preparation,
					};
	state.automaticRetry = automaticRetry;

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
				state: state.kind,
				retrySource: automaticRetry ? "automatic" : "manual",
			},
		},
		actor,
	);

	return { startRecordId: id };
}

export const RetryStartup: OperationSpec<
	StartupTarget & DecisionMetadata & { actor?: Actor },
	{ startRecordId: string }
> = {
	kind: "retry_startup",
	admission: "new_turn",
	decide(ctx, input) {
		const target = currentFailedStart(ctx, input.startRecordId);
		if (!target.ok) return target;
		const mutation = new Mutation(ctx.process);
		return accept({
			mutation,
			data: reserveRetry(mutation, target.failed, input.actor),
			metadata: modelOverrideMetadata(input),
		});
	},
};

export const AutomaticRetryStartup: OperationSpec<
	StartupTarget & { availabilityCause?: "availability_transition" | "startup_reconciliation" },
	AutomaticStartupRecoverySummary
> = {
	kind: "automatic_retry_startup",
	admission: "new_turn",
	decide(ctx, input) {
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

		reserveRetry(
			mutation,
			start,
			SYSTEM_ACTOR,
			{ ...retry, starts: retry.starts + 1, nextRetryAt: null },
			automaticRetryInput(ctx, start, retry.episodeStartRecordId),
		);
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

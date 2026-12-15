import { isDeepStrictEqual } from "node:util";
import {
	type Actor,
	type ProcessInstance,
	type ProcessLifecycleStatus,
	type ProcessProject,
	SYSTEM_ACTOR,
	type TurnId,
	type WorkerErrorClass,
} from "@leitwerk-dev/domain";
import { accept, type OperationSpec } from "../decision.js";
import { Mutation } from "../mutation.js";
import { selectTurn } from "../transitions.js";

/** @internal */
export interface DeferredProcessActivationExpected {
	processId: string;
	lifecycleStatus: ProcessLifecycleStatus;
	selectedTurnId: TurnId | null;
	title: string | null;
	paramsJson: string | null;
	projectId: string;
	projectKey: string;
	repoLocator: string;
	baseBranch: string;
	workBranch: string | null;
}

/** @internal */
export interface DeferredProcessActivationSnapshot extends DeferredProcessActivationExpected {
	instanceId: string;
	processMetadata: Record<string, unknown> | null;
	projectMetadata: Record<string, unknown> | null;
}

/** @internal */
export interface DeferredProcessActivationSnapshotQuery {
	projectKey: string;
	instanceId?: string;
	processId?: string;
}

/** @internal */
export type DeferredProcessActivationSnapshotResult =
	| {
			outcome: "ready";
			snapshots: DeferredProcessActivationSnapshot[];
	  }
	| {
			outcome: "process_not_found";
	  }
	| {
			outcome: "project_not_found";
	  };

/** @internal */
export interface DeferredProcessActivationEvent {
	eventType: string;
	data?: Record<string, unknown>;
	level: "info" | "warn" | "error";
	message: string;
}

/** @internal */
export interface PreparedDeferredProcessActivation {
	expected: DeferredProcessActivationExpected;
	workBranch: string;
	paramsJson: string;
	projectMetadata: Record<string, unknown> | null;
	selectedTurnId: TurnId;
	event: DeferredProcessActivationEvent;
	actor?: Actor;
}

/** @internal */
export type DeferredProcessActivationOutcome =
	| "activated"
	| "already_activated"
	| "stale"
	| "not_applicable"
	| "project_not_found"
	| "invalid_selected_turn";

/** @internal */
export interface DeferredProcessActivationFailure {
	expected: DeferredProcessActivationExpected;
	errorClass: WorkerErrorClass;
	event: DeferredProcessActivationEvent;
}

function expectedFactsMatch(
	process: ProcessInstance,
	project: ProcessProject,
	expected: DeferredProcessActivationExpected,
): boolean {
	return (
		process.processId === expected.processId &&
		process.lifecycleStatus === expected.lifecycleStatus &&
		process.selectedTurnId === expected.selectedTurnId &&
		process.title === expected.title &&
		process.paramsJson === expected.paramsJson &&
		project.id === expected.projectId &&
		project.key === expected.projectKey &&
		project.repoLocator === expected.repoLocator &&
		project.baseBranch === expected.baseBranch &&
		project.workBranch === expected.workBranch
	);
}

export interface ActivateDeferredProcessInput {
	instanceId: string;
	prepared: PreparedDeferredProcessActivation;
}

export const ActivateDeferredProcess: OperationSpec<
	ActivateDeferredProcessInput,
	{ outcome: DeferredProcessActivationOutcome }
> = {
	kind: "activate_deferred_process",
	decide(ctx, input) {
		const { prepared } = input;
		const project = ctx.deps.projects.getByInstanceAndKey(
			ctx.instanceId,
			prepared.expected.projectKey,
		);
		if (!project || project.id !== prepared.expected.projectId) {
			return accept({ data: { outcome: "project_not_found" } });
		}

		const exactReplay =
			ctx.process.processId === prepared.expected.processId &&
			ctx.process.selectedTurnId === prepared.selectedTurnId &&
			ctx.process.paramsJson === prepared.paramsJson &&
			project.workBranch === prepared.workBranch &&
			isDeepStrictEqual(project.metadata, prepared.projectMetadata);
		if (exactReplay) {
			return accept({ data: { outcome: "already_activated" } });
		}

		if (
			ctx.process.processId !== prepared.expected.processId ||
			ctx.process.lifecycleStatus !== "discovered" ||
			ctx.process.selectedTurnId !== null ||
			(project.workBranch !== prepared.expected.workBranch &&
				project.workBranch !== prepared.workBranch)
		) {
			return accept({ data: { outcome: "not_applicable" } });
		}
		if (!expectedFactsMatch(ctx.process, project, prepared.expected)) {
			return accept({ data: { outcome: "stale" } });
		}

		const actor = prepared.actor ?? SYSTEM_ACTOR;
		const mutation = new Mutation(ctx.process);
		mutation.patch.paramsJson = prepared.paramsJson;
		mutation.write((tx) => {
			tx.updateProject(project.id, {
				workBranch: prepared.workBranch,
				metadata: prepared.projectMetadata,
			});
		});
		mutation.event(prepared.event, actor);
		const failure = selectTurn(mutation, ctx.deps.processGraphs, {
			fromTurnId: null,
			toTurnId: prepared.selectedTurnId,
			trigger: "start",
			actor,
		});
		if (failure) return accept({ data: { outcome: "invalid_selected_turn" } });
		return accept({ mutation, data: { outcome: "activated" } });
	},
};

export interface ParkDeferredProcessActivationFailureInput {
	instanceId: string;
	failure: DeferredProcessActivationFailure;
}

export const ParkDeferredProcessActivationFailure: OperationSpec<
	ParkDeferredProcessActivationFailureInput,
	{ outcome: "parked" | "stale" | "not_applicable" | "project_not_found" }
> = {
	kind: "park_deferred_process_activation_failure",
	decide(ctx, input) {
		const project = ctx.deps.projects.getByInstanceAndKey(
			ctx.instanceId,
			input.failure.expected.projectKey,
		);
		if (!project || project.id !== input.failure.expected.projectId) {
			return accept({ data: { outcome: "project_not_found" } });
		}
		if (
			ctx.process.lifecycleStatus !== "discovered" ||
			ctx.process.selectedTurnId !== null ||
			project.workBranch !== input.failure.expected.workBranch
		) {
			return accept({ data: { outcome: "not_applicable" } });
		}
		if (!expectedFactsMatch(ctx.process, project, input.failure.expected)) {
			return accept({ data: { outcome: "stale" } });
		}

		const mutation = new Mutation(ctx.process);
		mutation.worker = {
			kind: "stop_with_reason",
			reason: `deferred_activation_failed:${input.failure.errorClass}`,
		};
		mutation.patch.lifecycleStatus = "error";
		mutation.event(input.failure.event);
		return accept({ mutation, data: { outcome: "parked" } });
	},
};

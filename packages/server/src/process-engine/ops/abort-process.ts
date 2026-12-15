import { type Actor, SYSTEM_ACTOR, toErrorMessage } from "@leitwerk-dev/domain";
import { canAbort } from "../../domain-logic/process-state-machine.js";
import { futureUpdatedFrame } from "../../future-execution/support.js";
import { planCancelScheduledAction } from "../../future-execution/transition-planner.js";
import { accept, type OperationSpec, reject } from "../decision.js";
import { Mutation } from "../mutation.js";
import { selectTurn } from "../transitions.js";
import type { ProcessEngineDeps } from "../types.js";

/** Fence accepted and pending execution without choosing the next business position. @internal */
export function supersedeExecution(
	mutation: Mutation,
	deps: ProcessEngineDeps,
	expectedTurnRecordId?: string,
) {
	const { id, currentExecution } = mutation.before;
	const start =
		currentExecution?.kind === "worker_start" ? deps.turnStarts.getById(currentExecution.id) : null;
	const recordId = start?.state.kind === "accepted" ? start.state.turnRecordId : null;
	if (expectedTurnRecordId !== undefined && expectedTurnRecordId !== recordId)
		return reject("stale_turn_record", "The approval's turn is no longer active");
	mutation.write((tx) => {
		tx.repos.mappedRuns.abortActiveByInstance(id);
		if (start?.state.kind === "starting") {
			tx.changeStart({
				id: start.id,
				expectedKind: "starting",
				state: { kind: "superseded", start: start.state.start },
			});
		}
		if (recordId && tx.repos.turnRecords.getById(recordId)?.status === "running")
			tx.updateTurn(recordId, { status: "superseded", endedAt: new Date().toISOString() });
	});
}

async function cleanUp(mutation: Mutation, deps: ProcessEngineDeps) {
	const { id, processId } = mutation.before;
	const registry = deps.getProcessActionRegistry?.();
	const handlers = registry?.getProcessGraph(processId)?.server?.cleanupHandlers;
	if (!registry || !handlers?.length) return;
	const context = registry.resolveContextData(processId, mutation.before);
	const projects = deps.projects.listByInstance(id);
	let state = context.state;
	for (const handler of handlers) {
		const result = await handler({
			process: mutation.process,
			projects,
			params: context.params,
			state,
			reason: "abort",
		});
		if (!result) continue;
		mutation.effects(result);
		if (result.state !== undefined) {
			state = result.state;
			mutation.patch.stateJson = JSON.stringify(state);
		}
	}
}

export interface AbortProcessInput {
	instanceId: string;
	actor?: Actor;
	expectedTurnRecordId?: string;
}

export const AbortProcess: OperationSpec<AbortProcessInput> = {
	kind: "abort_process",
	async decide({ process, deps }, input) {
		if (!canAbort(process.lifecycleStatus))
			return reject(
				"invalid_transition",
				"Process cannot be aborted in the current lifecycle status",
			);
		const mutation = new Mutation(process);
		const stale = supersedeExecution(mutation, deps, input.expectedTurnRecordId);
		if (stale) return stale;
		try {
			await cleanUp(mutation, deps);
		} catch (error) {
			return reject("process_cleanup_failed", toErrorMessage(error));
		}
		const actor = input.actor ?? SYSTEM_ACTOR;
		const { selectedTurnId, lifecycleStatus } = mutation.process;
		const failure = selectTurn(mutation, deps.processGraphs, {
			toTurnId: null,
			trigger: "abort",
			lifecycleStatus: "aborted",
			actor,
		});
		if (failure) return failure;
		// Without a selection change there is no turn_selected event to attribute.
		if (selectedTurnId === null) {
			mutation.event(
				{
					eventType: "process_aborted",
					level: "info",
					message: "Process aborted",
					data: {
						fromTurnId: null,
						toTurnId: null,
						fromLifecycleStatus: lifecycleStatus,
						toLifecycleStatus: "aborted",
						trigger: "abort",
					},
				},
				actor,
			);
		}
		for (const execution of deps.futureExecutions.listByInstance(process.id)) {
			const plan = planCancelScheduledAction(execution, process.id);
			if (!plan) continue;
			mutation.write((tx) => {
				tx.applyFuture(plan);
			});
			mutation.broadcasts.push(futureUpdatedFrame(execution, "deleted"));
		}
		return accept({ mutation });
	},
};

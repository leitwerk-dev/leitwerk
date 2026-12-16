import type { ProcessObservationUpdate } from "@leitwerk-dev/process-sdk";
import { accept, type OperationSpec, reject } from "../decision.js";
import { Mutation } from "../mutation.js";
import { reserveSelectedTurnStart } from "../transitions.js";
import { writeTurnWait } from "../turn-wait-state.js";
import type { DecideContext } from "../types.js";

import { supersedeExecution } from "./abort-process.js";

/** Compare the state that authorized an integration read under the process lock. @internal */
export function observationSuperseded(
	{ process, deps }: Pick<DecideContext, "process" | "deps">,
	input: ProcessObservationUpdate,
) {
	const expected = input.expected;
	const projects =
		input.projectsJson === undefined ? null : deps.projects.listByInstance(process.id);
	return (
		(input.expiresAt !== undefined &&
			(!Number.isSafeInteger(input.expiresAt) || Date.now() >= input.expiresAt)) ||
		expected.id !== process.id ||
		expected.processId !== process.processId ||
		expected.planRevision !== process.planRevision ||
		expected.paramsJson !== process.paramsJson ||
		expected.stateJson !== process.stateJson ||
		expected.selectedTurnId !== process.selectedTurnId ||
		expected.lifecycleStatus !== process.lifecycleStatus ||
		JSON.stringify(expected.currentExecution) !== JSON.stringify(process.currentExecution) ||
		Object.keys(input.metadata ?? {}).some(
			(key) => JSON.stringify(expected.metadata?.[key]) !== JSON.stringify(process.metadata?.[key]),
		) ||
		(projects && input.projectsJson !== JSON.stringify(projects)) ||
		(input.project && !projects?.some(({ id }) => id === input.project?.id))
	);
}

/** Background reads happen outside the process lock; their writes never bypass coordination. @internal */
export const ApplyProcessObservation: OperationSpec<
	ProcessObservationUpdate & { instanceId: string }
> = {
	kind: "process_observation",
	decide({ process, deps }, input) {
		if (observationSuperseded({ process, deps }, input))
			return reject("observation_superseded", "The observation expired or the process changed");
		const definition = deps.processGraphs.get(process.processId);
		if (!definition) return reject("process_not_found", "Process definition is unavailable");
		const mutation = new Mutation(process);
		mutation.preserveUpdatedAt = input.preserveUpdatedAt;
		if (input.state !== undefined) {
			const state = definition.stateCodec.parse(input.state);
			mutation.patch.stateJson = JSON.stringify(definition.stateCodec.serialize(state));
		}
		if (input.project) {
			const { id, ...coordinates } = input.project;
			mutation.write((tx) => {
				tx.updateProject(id, coordinates);
			});
			mutation.patch.externalUrl = coordinates.externalUrl;
		}
		if (input.metadata) mutation.patch.metadata = { ...process.metadata, ...input.metadata };
		if (input.lifecycleStatus || input.interrupt) {
			if (["completed", "aborted"].includes(process.lifecycleStatus))
				return reject("invalid_transition", "Terminal processes cannot resume maintenance");
			if (input.interrupt && !definition.turns.has(input.interrupt.turnId))
				return reject("invalid_transition", "Maintenance recovery turn is unavailable");
			supersedeExecution(mutation, deps);
			writeTurnWait(mutation, null);
			mutation.patch.currentExecution = null;
			mutation.patch.selectedTurnId = input.lifecycleStatus
				? null
				: (input.interrupt?.turnId ?? process.selectedTurnId);
			mutation.patch.lifecycleStatus = input.lifecycleStatus ?? "waiting";
			if (input.interrupt && !input.lifecycleStatus) {
				const turn = definition.turns.get(input.interrupt.turnId)?.definition;
				if (!turn || (turn.kind !== "llm" && turn.kind !== "automatic") || !turn.waitFor)
					return reject(
						"invalid_transition",
						"Maintenance recovery requires an existing gated worker turn",
					);
				reserveSelectedTurnStart(mutation, input.interrupt.turnId, turn.kind);
			}
			mutation.worker = {
				kind: "stop_with_reason",
				reason: input.interrupt?.reason ?? "MR maintenance finished",
			};
			mutation.event({
				eventType: input.lifecycleStatus
					? `process_${input.lifecycleStatus}`
					: "maintenance_interrupted",
				level: "info",
				message: input.interrupt?.reason ?? "MR maintenance finished",
			});
		}
		return accept({ mutation });
	},
};

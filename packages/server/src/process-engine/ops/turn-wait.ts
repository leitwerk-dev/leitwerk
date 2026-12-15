import { type Actor, SYSTEM_ACTOR } from "@leitwerk-dev/domain";
import type { InitialProcessBinding } from "@leitwerk-dev/process-sdk";
import { accept, modelOverrideMetadata, type OperationSpec, reject } from "../decision.js";
import { type DecisionMetadata, Mutation } from "../mutation.js";
import { selectTurn } from "../transitions.js";
import { pendingTurnWait, turnWaitPredicate, writeTurnWait } from "../turn-wait-state.js";

/** Initialize waiting after a compatible process-definition migration. */
export const ArmTurnWait: OperationSpec<{ instanceId: string }> = {
	kind: "arm_turn_wait",
	admission: "new_turn",
	decide({ process, deps }) {
		if (
			pendingTurnWait(process) ||
			process.currentExecution ||
			!process.selectedTurnId ||
			process.lifecycleStatus !== "active" ||
			!turnWaitPredicate(deps.processGraphs, process)
		)
			return accept();
		const mutation = new Mutation(process);
		const failure = selectTurn(mutation, deps.processGraphs, {
			toTurnId: process.selectedTurnId,
		});
		return failure ?? accept({ mutation });
	},
};

interface ResolveTurnWaitInput {
	instanceId: string;
	waitId: string;
	revision: number;
	paramsJson: string | null;
	stateJson: string | null;
	projectsJson: string;
	/** State validated and encoded by the readiness service. */
	nextStateJson?: string;
	initialBinding?: InitialProcessBinding;
	result: "ready" | "waiting" | "complete" | "abort" | "bind" | "retry" | "error";
	message?: string;
	now: number;
	pollIntervalMs: number;
}

/** Commit a check made outside the process lock, only if its inputs are still current. */
export const ResolveTurnWait: OperationSpec<ResolveTurnWaitInput> = {
	kind: "resolve_turn_wait",
	admission: "new_turn",
	decide({ process, deps }, input) {
		const wait = pendingTurnWait(process);
		const projects = deps.projects.listByInstance(process.id);
		if (
			!wait ||
			wait.id !== input.waitId ||
			wait.revision !== input.revision ||
			process.selectedTurnId !== wait.turnId ||
			process.lifecycleStatus !== "waiting" ||
			process.paramsJson !== input.paramsJson ||
			process.stateJson !== input.stateJson ||
			JSON.stringify(projects) !== input.projectsJson
		) {
			return reject("turn_wait_superseded", "The waiting condition has changed");
		}
		const mutation = new Mutation(process);
		if (input.nextStateJson !== undefined && !["retry", "error"].includes(input.result))
			mutation.patch.stateJson = input.nextStateJson;
		if (input.result === "bind") {
			const binding = input.initialBinding;
			if (
				!binding?.projects.length ||
				!wait.initialSelection ||
				process.currentExecution ||
				projects.length ||
				deps.turnStarts.listByInstance(process.id).length ||
				deps.turnRecords.listByInstance(process.id).length
			)
				return reject(
					"startup_binding_unavailable",
					"Initial bindings require a process without projects or execution history",
				);
			if (
				Object.keys(binding.metadata ?? {}).some(
					(key) => key === "turnWait" || Object.hasOwn(process.metadata ?? {}, key),
				)
			)
				return reject(
					"startup_binding_superseded",
					"Initial repository binding cannot replace retained metadata",
				);
			const definition = deps.processGraphs.get(process.processId);
			if (!definition) return reject("process_not_found", "Process definition is unavailable");

			mutation.patch.paramsJson = JSON.stringify(
				definition.paramsCodec.serialize(definition.paramsCodec.parse(binding.params)),
			);
			mutation.patch.metadata = {
				...process.metadata,
				...binding.metadata,
				...(binding.settingsContext ? { settingsContext: binding.settingsContext } : {}),
			};
			mutation.write((tx) => {
				for (const project of binding.projects)
					tx.createProject({ ...project, instanceId: process.id });
			});
			writeTurnWait(mutation, {
				...wait,
				revision: wait.revision + 1,
				message: null,
				failures: 0,
				nextCheckAt: 0,
			});
			mutation.event({
				eventType: "initial_repositories_bound",
				level: "info",
				message: "Startup repository bindings resolved",
				data: { projectKeys: binding.projects.map((p) => p.key) },
			});
			return accept({ mutation });
		}
		if (input.result === "ready") {
			writeTurnWait(mutation, null);
			mutation.waitForAdmission = wait.id;
			mutation.start = { ...wait.start };
			mutation.patch.currentExecution = { kind: "worker_start", id: wait.start.id };
			mutation.patch.lifecycleStatus = "active";
			return accept({ mutation, metadata: wait.metadata });
		}
		if (input.result === "complete" || input.result === "abort") {
			writeTurnWait(mutation, null);
			mutation.patch.selectedTurnId = null;
			mutation.patch.currentExecution = null;
			mutation.patch.lifecycleStatus = input.result === "abort" ? "aborted" : "completed";
			mutation.event({
				eventType: input.result === "abort" ? "process_aborted" : "process_completed",
				level: "info",
				message: input.message ?? "Waiting condition completed the process",
			});
			return accept({ mutation });
		}
		const failures = input.result === "retry" ? wait.failures + 1 : 0;
		const message = input.message ?? null;
		writeTurnWait(mutation, {
			...wait,
			revision: wait.revision + 1,
			status: input.result === "error" ? "error" : "waiting",
			failures,
			message,
			nextCheckAt:
				input.now +
				(failures
					? Math.min(300_000, input.pollIntervalMs * 2 ** Math.min(failures, 8))
					: input.pollIntervalMs),
		});
		if (input.result === "error") mutation.patch.lifecycleStatus = "error";
		if (message !== wait.message)
			mutation.event({
				eventType: message ? "turn_wait_failed" : "turn_wait_recovered",
				level: message ? "warn" : "info",
				message: message ?? "Waiting condition recovered",
				data: { turnId: wait.turnId, retryable: input.result === "retry", safeSummary: message },
			});
		mutation.preserveUpdatedAt =
			input.result !== "error" &&
			message === wait.message &&
			mutation.process.stateJson === process.stateJson;
		return accept({ mutation });
	},
};

export const RetryTurnWait: OperationSpec<
	DecisionMetadata & { instanceId: string; actor?: Actor }
> = {
	kind: "retry_turn_wait",
	admission: "new_turn",
	decide({ process }, input) {
		const wait = pendingTurnWait(process);
		if (!wait || wait.status !== "error" || process.lifecycleStatus !== "error")
			return reject("retry_target_missing", "No failed waiting condition is current");
		const mutation = new Mutation(process);
		writeTurnWait(mutation, {
			...wait,
			// An operator retry starts a new recovery episode with the operator's inputs.
			start: { ...wait.start, state: { ...wait.start.state, automaticRetry: undefined } },
			status: "waiting",
			revision: wait.revision + 1,
			nextCheckAt: 0,
			failures: 0,
			message: null,
			metadata: { ...wait.metadata, ...modelOverrideMetadata(input) },
		});
		mutation.patch.lifecycleStatus = "waiting";
		mutation.event(
			{
				eventType: "turn_wait_retry",
				level: "info",
				message: "Waiting condition retry requested",
				data: { turnId: wait.turnId },
			},
			input.actor ?? SYSTEM_ACTOR,
		);
		return accept({ mutation });
	},
};

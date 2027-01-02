import type {
	WorkerPiConfig,
	WorkerRuntimeConfigSnapshot,
} from "@leitwerk-dev/protocol/config-snapshot";
import type { LeitwerkConfig } from "./config/config-types.js";
import { resolveWorkerPiAgentDir } from "./supervisor/worker-storage-layout.js";

/** Project only values that apply to this worker. Model and retry policy belong to the start. @internal */
export function buildWorkerPiConfig(config: LeitwerkConfig, processId: string): WorkerPiConfig {
	const process = config.process_configs?.[processId]?.pi;
	return {
		agentDir: resolveWorkerPiAgentDir(config),
		defaultSystemPromptTemplate: config.pi.system_prompt_template,
		systemPromptTemplate: process?.system_prompt_template,
		appendSystemPromptTemplate: process?.append_system_prompt_template,
	};
}

/** @internal */
export function buildWorkerRuntimeSettingsSnapshot(
	config: LeitwerkConfig,
): WorkerRuntimeConfigSnapshot {
	const {
		heartbeat_interval,
		turn_max_duration,
		turn_inactivity_timeout,
		turn_abort_grace_period,
	} = config.workers;
	return {
		heartbeat_interval,
		turn_max_duration,
		turn_inactivity_timeout,
		turn_abort_grace_period,
	};
}

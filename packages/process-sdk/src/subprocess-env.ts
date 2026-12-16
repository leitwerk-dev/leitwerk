import {
	WORKER_IPC_CONNECT_TOKEN_ENV,
	WORKER_IPC_RECONNECT_ENV,
	WORKER_SNAPSHOT_TOKEN_ENV,
} from "@leitwerk-dev/worker-protocol";

/** @public */
export type SubprocessEnvInput = Record<string, string | undefined>;

export const INTERNAL_REPOSITORY_GIT_SSH_ENV_PREFIX = "LEITWERK_INTERNAL_REPOSITORY_GIT_SSH_";
export const INTERNAL_REPOSITORY_GIT_HTTPS_ENV_PREFIX = "LEITWERK_INTERNAL_REPOSITORY_GIT_HTTPS_";

/** @internal */
export const WORKER_SUBPROCESS_SENSITIVE_ENV_KEYS = [
	WORKER_IPC_CONNECT_TOKEN_ENV,
	WORKER_IPC_RECONNECT_ENV,
	WORKER_SNAPSHOT_TOKEN_ENV,
] as const;

const SENSITIVE_ENV_KEYS = new Set<string>([
	...WORKER_SUBPROCESS_SENSITIVE_ENV_KEYS,
	"LEITWERK_CREDENTIAL_ENCRYPTION_KEY",
	"SSH_AUTH_SOCK",
	"SSH_AGENT_PID",
	"GIT_SSH",
	"GIT_SSH_COMMAND",
	"GIT_ASKPASS",
	"SSH_ASKPASS",
]);

/**
 * Builds an environment for worker-executed repository shell/tool commands.
 *
 * Worker IPC and session-snapshot credentials are valid only for the worker
 * process itself. Repository scripts, git hooks, package managers, and other
 * tool subprocesses must not receive them.
 */
/** @public */
export function sanitizeWorkerSubprocessEnv(
	baseEnv: SubprocessEnvInput = process.env,
	overrides: SubprocessEnvInput = {},
): NodeJS.ProcessEnv {
	const sanitized: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries({ ...baseEnv, ...overrides })) {
		if (
			SENSITIVE_ENV_KEYS.has(key) ||
			key.startsWith(INTERNAL_REPOSITORY_GIT_SSH_ENV_PREFIX) ||
			key.startsWith(INTERNAL_REPOSITORY_GIT_HTTPS_ENV_PREFIX) ||
			key.startsWith("GIT_CONFIG_") ||
			/(?:^|_)(?:TOKEN|API_KEY|PASSWORD|SECRET)$/.test(key) ||
			value === undefined
		) {
			continue;
		}
		sanitized[key] = value;
	}
	return sanitized;
}

import type {
	WorkerFailedPayload,
	WorkerLifecycleParkedPayload,
	WorkerStartPayload,
	WorkerTurnFailedPayload,
} from "@leitwerk-dev/worker-protocol";
import type { WorkerDiagnosticPayload } from "../diagnostics.js";
import { ProviderStartupFailure } from "../provider-startup-failure.js";
import { transportErrorDetails } from "../transport-error.js";
import { classifyRuntimeError } from "../turn-execution-error.js";
import type { TurnTerminal } from "../worker-ipc-reporter.js";
import type { WorkerRuntimeState, WorkerSnapshotPoint } from "./lifecycle-reducer.js";

export interface WorkerFailureSessionContext {
	selectedTurnId: string | null;
	lifecycleStatus: string;
	snapshotTreeFile?: string;
}

export type WorkerFailure =
	| { kind: "bootstrap"; error: unknown; payload: WorkerStartPayload }
	| {
			kind: "mandatory_snapshot";
			error: unknown;
			point: WorkerSnapshotPoint;
			correlation: TurnTerminal["payload"];
	  }
	| {
			kind: "dispatch";
			error: unknown;
			state: WorkerRuntimeState;
			session: WorkerFailureSessionContext | null;
	  }
	| { kind: "cleanup"; error: unknown; session: WorkerFailureSessionContext | null }
	| { kind: "transport"; error: unknown };

export type WorkerFailureTerminal =
	| {
			kind: "turn_failed";
			payload: WorkerTurnFailedPayload;
	  }
	| { kind: "worker_failed"; payload: WorkerFailedPayload }
	| { kind: "park"; payload: WorkerLifecycleParkedPayload }
	| { kind: "transport_lost" };

export interface WorkerFailureDisposition {
	diagnostic: WorkerDiagnosticPayload | null;
	stderrMessage: string;
	snapshotTreeFile?: string;
	terminal: WorkerFailureTerminal;
	exitCode?: number;
}

export function extractSecretValuesFromPayload(
	payload: WorkerStartPayload | null | undefined,
): string[] {
	if (!payload) return [];
	const secrets = new Set<string>();
	if (payload.bootstrap.kind === "llm" && payload.bootstrap.credential?.values) {
		for (const value of Object.values(payload.bootstrap.credential.values)) {
			if (typeof value === "string" && value.trim() !== "") secrets.add(value.trim());
		}
	}
	for (const value of extractDockerRegistrySecretValues(payload)) secrets.add(value);
	for (const credential of payload.repositoryCredentials ?? []) {
		const value = credential.kind === "git_ssh" ? credential.privateKey : credential.password;
		if (value) {
			secrets.add(value);
			secrets.add(encodeURIComponent(value));
		}
	}
	return Array.from(secrets);
}

export function extractDockerRegistrySecretValues(payload: WorkerStartPayload): string[] {
	const secrets = new Set<string>();
	for (const credential of payload.dockerRegistryCredentials ?? []) {
		secrets.add(credential.password);
		secrets.add(Buffer.from(`${credential.username}:${credential.password}`).toString("base64"));
		secrets.add(Buffer.from(credential.password).toString("base64"));
		secrets.add(encodeURIComponent(credential.password));
	}
	return Array.from(secrets)
		.filter(Boolean)
		.sort((a, b) => b.length - a.length);
}

export function redactSecrets(message: string, secrets: readonly string[]): string {
	let result = message;
	for (const secret of secrets) {
		if (secret) result = result.split(secret).join("<redacted>");
	}
	return result;
}

function bounded(message: string): string {
	return message.length > 200 ? `${message.slice(0, 197)}...` : message;
}

function bootstrapCode(error: unknown): Pick<WorkerFailedPayload, "errorCode" | "retryAt"> {
	if (error instanceof ProviderStartupFailure)
		return { errorCode: error.code, retryAt: error.retryAt };
	const code = (error as { code?: unknown })?.code;
	const normalized = typeof code === "string" ? code.trim() : "";
	return {
		errorCode:
			normalized && normalized !== "provider_startup_transient" ? normalized : "bootstrap_failed",
	};
}

/** Pure normalization boundary for every failure owned by the worker runtime. */
export function normalizeWorkerFailure(failure: WorkerFailure): WorkerFailureDisposition {
	const secrets = extractSecretValuesFromPayload(
		failure.kind === "bootstrap" ? failure.payload : null,
	);
	const classified = classifyRuntimeError(failure.error, "infrastructure");
	const message = redactSecrets(classified.message, secrets);

	if (failure.kind === "transport") {
		return {
			diagnostic: null,
			stderrMessage: message,
			terminal: { kind: "transport_lost" },
			exitCode: 1,
		};
	}

	if (failure.kind === "mandatory_snapshot") {
		const { turnRecordId, turnId, turnType, pathType, forkPiEntryId, resultPiEntryId } =
			failure.correlation;
		const prefix = `Mandatory session snapshot upload failed before ${failure.point}: `;
		const summary = message.startsWith(prefix) ? message : prefix + message;
		const errorClass = classified.errorClass;
		const details = { reason: failure.point, transport: transportErrorDetails(failure.error) };
		return {
			diagnostic: {
				level: "error",
				code: "session_snapshot.upload_failed",
				message: summary,
				errorClass,
				turnRecordId,
				turnId,
				details,
			},
			stderrMessage: summary,
			terminal: {
				kind: "turn_failed",
				payload: {
					turnRecordId,
					turnId,
					turnType,
					pathType: pathType ?? "primary",
					forkPiEntryId: forkPiEntryId ?? null,
					resultPiEntryId: resultPiEntryId ?? null,
					errorSummary: summary,
					errorClass,
					failureDetails: details,
				},
			},
		};
	}

	if (failure.kind === "bootstrap") {
		const summary = `Worker bootstrap failed: ${message}`;
		return {
			diagnostic: {
				level: "error",
				code: "bootstrap.failed",
				message: summary,
				errorClass: "infrastructure",
			},
			stderrMessage: summary,
			snapshotTreeFile:
				failure.payload.bootstrap.kind === "llm"
					? failure.payload.treePaths.primaryTreeFile
					: undefined,
			terminal: {
				kind: "worker_failed",
				payload: {
					state: "bootstrapping",
					...bootstrapCode(failure.error),
					message: bounded(summary),
					errorClass: "infrastructure",
					selectedTurnId: failure.payload.processSnapshot.selectedTurnId ?? null,
				},
			},
			exitCode: 1,
		};
	}

	const { session } = failure;
	const isCleanup = failure.kind === "cleanup";
	const summary = `${isCleanup ? "Worker cleanup failed" : "Worker dispatch failed"}: ${message}`;
	const diagnostic: WorkerDiagnosticPayload = {
		level: "error",
		code: isCleanup ? "cleanup.failed" : "runtime.dispatch_failed",
		message: summary,
		errorClass: classified.errorClass,
	};
	if (failure.kind === "dispatch" && session && session.lifecycleStatus !== "error") {
		return {
			diagnostic,
			stderrMessage: message,
			terminal: {
				kind: "park",
				payload: {
					selectedTurnId: session.selectedTurnId,
					reason: message,
					errorClass: classified.errorClass,
				},
			},
		};
	}

	return {
		diagnostic,
		stderrMessage: summary,
		snapshotTreeFile: session?.snapshotTreeFile,
		terminal: {
			kind: "worker_failed",
			payload: {
				state: isCleanup ? "cleanup" : failure.state,
				errorCode: isCleanup ? "cleanup_failed" : "runtime_dispatch_failed",
				message: bounded(message),
				errorClass: classified.errorClass,
				selectedTurnId: session?.selectedTurnId ?? null,
			},
		},
		exitCode: 1,
	};
}

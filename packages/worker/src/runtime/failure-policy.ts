import {
	isTransientWorkerStartupCode,
	type ProcessTurnRecordPathType,
	type ProcessTurnType,
} from "@leitwerk-dev/domain";
import type {
	WorkerFailedPayload,
	WorkerLifecycleParkedPayload,
	WorkerStartPayload,
	WorkerTurnFailedPayload,
} from "@leitwerk-dev/worker-protocol";
import type { WorkerDiagnosticPayload } from "../diagnostics.js";
import { ProviderStartupFailure } from "../provider-startup-failure.js";
import { transportErrorDetails } from "../transport-error.js";
import { classifyRuntimeError, type TurnExecutionError } from "../turn-execution-error.js";
import type { WorkerRuntimeState, WorkerSnapshotPoint } from "./lifecycle-reducer.js";

export interface WorkerFailureSessionContext {
	selectedTurnId: string | null;
	lifecycleStatus: string;
	snapshotTreeFile?: string;
}

export interface WorkerTurnFailureCorrelation {
	turnRecordId: string;
	turnId: string;
	turnType?: ProcessTurnType;
	pathType?: ProcessTurnRecordPathType;
	forkPiEntryId?: string | null;
	resultPiEntryId?: string | null;
}

export type WorkerFailure =
	| { kind: "bootstrap"; error: unknown; payload: WorkerStartPayload }
	| {
			kind: "turn";
			error: TurnExecutionError;
			correlation: WorkerTurnFailureCorrelation;
	  }
	| {
			kind: "mandatory_snapshot";
			error: unknown;
			point: WorkerSnapshotPoint;
			correlation: WorkerTurnFailureCorrelation;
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

function sanitizeExceptionClass(error: unknown): string | null {
	if (!error || typeof error !== "object") return null;
	const ctorName =
		"name" in error && typeof error.name === "string" && error.name.trim()
			? error.name.trim()
			: error.constructor?.name;
	if (!ctorName || ctorName === "Object") return null;
	const sanitized = ctorName.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 80);
	return sanitized.length > 0 ? sanitized : null;
}

function inferBootstrapPhase(
	error: unknown,
	message: string,
): "workspace_preparation" | "bootstrap" {
	const rawCode =
		error && typeof error === "object" && "code" in error && typeof error.code === "string"
			? error.code
			: "";
	if (
		/workspace|git|clone|repository|repo_clone|ssh/i.test(rawCode) ||
		/\b(git clone|repository|workspace preparation|prepare workspace|checkout)\b/i.test(message)
	) {
		return "workspace_preparation";
	}
	return "bootstrap";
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

	if (failure.kind === "turn" || failure.kind === "mandatory_snapshot") {
		const correlation = failure.correlation;
		const turnError = failure.kind === "turn" ? failure.error : null;
		const summary =
			failure.kind === "mandatory_snapshot"
				? message.startsWith(`Mandatory session snapshot upload failed before ${failure.point}: `)
					? message
					: `Mandatory session snapshot upload failed before ${failure.point}: ${message}`
				: (turnError?.message ?? message);
		const errorClass = turnError?.errorClass ?? classified.errorClass;
		const payload: WorkerTurnFailedPayload = {
			turnRecordId: correlation.turnRecordId,
			turnId: correlation.turnId,
			turnType: correlation.turnType ?? "llm",
			pathType: correlation.pathType ?? "primary",
			errorSummary: summary,
			errorClass,
			forkPiEntryId: correlation.forkPiEntryId ?? null,
			resultPiEntryId: correlation.resultPiEntryId ?? null,
			...(turnError?.failureCode ? { failureCode: turnError.failureCode } : {}),
			...(failure.kind === "mandatory_snapshot"
				? {
						failureDetails: {
							reason: failure.point,
							transport: transportErrorDetails(failure.error),
						},
					}
				: turnError?.failureDetails
					? { failureDetails: turnError.failureDetails }
					: {}),
			...(turnError?.recoveryContext ? { recoveryContext: turnError.recoveryContext } : {}),
		};
		return {
			diagnostic: {
				level: "error",
				code:
					failure.kind === "mandatory_snapshot"
						? "session_snapshot.upload_failed"
						: "turn.execution_failed",
				message:
					failure.kind === "mandatory_snapshot" ? summary : `Turn execution failed: ${summary}`,
				errorClass,
				turnRecordId: correlation.turnRecordId,
				turnId: correlation.turnId,
				...(failure.kind === "mandatory_snapshot"
					? { details: payload.failureDetails ?? undefined }
					: {}),
			},
			stderrMessage: summary,
			terminal: { kind: "turn_failed", payload },
		};
	}

	if (failure.kind === "bootstrap") {
		const summary = `Worker bootstrap failed: ${message}`;
		const codeInfo = bootstrapCode(failure.error);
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
					...codeInfo,
					message: bounded(summary),
					errorClass: "infrastructure",
					selectedTurnId: failure.payload.processSnapshot.selectedTurnId ?? null,
					phase: inferBootstrapPhase(failure.error, message),
					exceptionClass: sanitizeExceptionClass(failure.error),
					providerReason: codeInfo.errorCode,
					retryable: isTransientWorkerStartupCode(codeInfo.errorCode),
					failedAt: new Date().toISOString(),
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

import type { ResolvedWorkerProcess } from "@leitwerk-dev/extension-runtime";
import type { EventBus, PiCustomTool } from "@leitwerk-dev/process-sdk";
import type { DevelopmentToolEnvironment } from "../development-tool-environment.js";
import type { WorkerIpc } from "../ipc.js";
import type { PiTreeHandleFactory } from "../pi-adapter.js";
import type { PromptGuardScheduler, PromptGuardTimer } from "../prompt-guards.js";
import type { WorkerSessionSnapshotExchange } from "../session-snapshot-exchange.js";
import type { RunRootGitOps } from "../workspace/run-root.js";
import type { CredentialRefreshDescriptor } from "./bootstrap-session.js";

export type WorkerRuntimeTimer = PromptGuardTimer;

/** @internal */
export interface WorkerRuntimeScheduler extends PromptGuardScheduler {
	/** @internal */
	sleep(delayMs: number): Promise<void>;
	/** @internal */
	now(): Date;
}

/** @internal */
export const nodeWorkerRuntimeScheduler: WorkerRuntimeScheduler = {
	setTimeout(handler, delayMs) {
		return setTimeout(handler, delayMs);
	},
	clearTimeout(timer) {
		clearTimeout(timer);
	},
	sleep(delayMs) {
		return new Promise((resolve) => setTimeout(resolve, delayMs));
	},
	now() {
		return new Date();
	},
};

/** @internal */
export interface WorkerRuntimeConfig {
	instanceId: string;
	workerId: string;
	heartbeatIntervalMs?: number;
	turnMaxDurationMs?: number;
	turnInactivityTimeoutMs?: number;
	turnAbortGracePeriodMs?: number;
}

/** @internal */
export interface ResultImageToolFactory {
	create(input: {
		/** @internal */
		workspaceRoot?: string;
		/** @internal */
		instanceId: string;
		/** @internal */
		turnRecordId: string;
	}): PiCustomTool | null;
}

/** @internal */
export interface WorkerRuntimeAdapters {
	transport: WorkerIpc;
	sessionSnapshots: WorkerSessionSnapshotExchange;
	resultImageTools: ResultImageToolFactory;
	piFactory: PiTreeHandleFactory;
	gitOps: RunRootGitOps;
	developmentTools?: DevelopmentToolEnvironment;
	scheduler: WorkerRuntimeScheduler;
	exit(code: number): void;
	/** Internal test seam; pauses before bootstrap and worker acceptance. @internal */
	beforeTurnBootstrap?(turnId: string): Promise<void>;
	stderr?: NodeJS.WritableStream;
	extensionEvents?: EventBus;
	sampleCredentials?: (descriptor: CredentialRefreshDescriptor) => Promise<{
		/** @internal */
		values: Record<string, string>;
		/** @internal */
		fingerprint: string;
	}>;
	resolveWorkerProcess?: (
		processId: string,
		opts?: {
			/** @internal */
			paramsJson?: string | null;
			/** @internal */
			stateJson?: string | null;
		},
	) => Promise<ResolvedWorkerProcess | undefined> | ResolvedWorkerProcess | undefined;
}

/** @internal */
export interface WorkerRuntimeOptions {
	config: WorkerRuntimeConfig;
	adapters: WorkerRuntimeAdapters;
}

import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
	InspectionProduct,
	PreparedTurnStart,
	ProcessInstance,
	ProcessProject,
	ProcessSemanticEntryRefKey,
} from "@leitwerk-dev/domain";
import type { ResolvedWorkerProcess } from "@leitwerk-dev/extension-runtime";
import type { WorkerReadyPayload, WorkerStartPayload } from "@leitwerk-dev/worker-protocol";
import type { DevelopmentToolEnvironment } from "../development-tool-environment.js";
import type { WorkerDiagnosticPayload } from "../diagnostics.js";
import { DockerRegistryCredentials } from "../docker-registry-credentials.js";
import type { InputItem } from "../input-consumer.js";
import type { PiTreeHandle, PiTreeHandleFactory } from "../pi-adapter.js";
import {
	SnapshotUploadError,
	type WorkerSessionSnapshotExchange,
} from "../session-snapshot-exchange.js";
import { transportErrorDetails } from "../transport-error.js";
import { isLlmWorkerStartPayload } from "../worker-start-payload.js";
import type { RunRootGitOps } from "../workspace/run-root.js";
import type { WorkerRuntimeScheduler } from "./adapters.js";
import {
	activatePreparedStart,
	type BootstrapWorkerRuntimeResult,
	bootstrapWorkerRuntime,
} from "./bootstrap.js";
import { type RecordedOutcome, readRetainedOutcome } from "./recorded-outcome.js";
import type { WorkerRuntimeSettings } from "./settings.js";
import { type RequestRecovery, snapshotDigest } from "./turn-recovery.js";

interface PreparedSessionBase {
	recoveryVersion?: 1;
	outcomeContract?: Record<string, unknown>;
	scopedSettings?: import("@leitwerk-dev/domain").ScopedSettingsSnapshot;
	processSnapshot: ProcessInstance;
	projectSnapshots: ProcessProject[];
	resolvedWorkerProcess: ResolvedWorkerProcess;
	selectedTurnId: string;
	startRecordId: string;
	proposedTurnRecordId: string;
	startAccepted: boolean;
	llmPreparation?: NonNullable<WorkerStartPayload["llmPreparation"]>;
	treeFile: string;
	workspaceRoot: string;
	turnResultMarkdownBySemanticRef?: Partial<Record<ProcessSemanticEntryRefKey, string>>;
	turnResultMarkdownByProduct?: Record<string, string>;
	inspectionProducts?: InspectionProduct[];
	settings: WorkerRuntimeSettings;
	integrationTools: NonNullable<WorkerStartPayload["integrationTools"]>;
	iteration?: NonNullable<WorkerStartPayload["iteration"]>;
}

export interface PreparedAutomaticSession extends PreparedSessionBase {
	kind: "automatic";
	piAvailable: false;
}

export interface PreparedLlmSession extends PreparedSessionBase {
	recordedOutcome?: RecordedOutcome;
	kind: "llm";
	preparedTurnStart: PreparedTurnStart;
	piAvailable: boolean;
}

export type PreparedWorkerSession = PreparedAutomaticSession | PreparedLlmSession;

/** @internal */
export interface CredentialRefreshDescriptor
	extends NonNullable<BootstrapWorkerRuntimeResult["credentialRefresh"]> {}

export interface WorkerBootstrapCompletion {
	session: PreparedWorkerSession;
	pendingInputs: InputItem[];
	readyPayload: WorkerReadyPayload;
	credentialRefresh?: CredentialRefreshDescriptor;
	diagnostics: string[];
}

function prepareSession(
	bootstrapped: BootstrapWorkerRuntimeResult,
	settings: WorkerRuntimeSettings,
): PreparedWorkerSession {
	const payload = bootstrapped.startPayload;
	const process = bootstrapped.resolvedWorkerProcess;
	if (!process)
		throw new Error(`Worker process '${bootstrapped.processSnapshot.processId}' is unavailable`);
	const selectedTurnId = payload.turnStart.turnId;
	const binding = process.turns.get(selectedTurnId);
	const handler = process.workerTurns.get(selectedTurnId);
	if (!binding || !handler) throw new Error(`Selected turn '${selectedTurnId}' is unavailable`);
	const turnStartState = payload.turnStart.state;
	if (turnStartState.kind !== "starting" && turnStartState.kind !== "accepted") {
		throw new Error(`Worker start '${payload.turnStart.id}' has no prepared turn`);
	}
	const preparedKind =
		turnStartState.kind === "starting" ? turnStartState.start.kind : payload.turnStart.turnType;
	if (binding.definition.kind !== preparedKind) {
		throw new Error(
			`Prepared ${preparedKind} start does not match selected ${binding.definition.kind} turn`,
		);
	}
	const base = {
		recoveryVersion: payload.recoveryVersion,
		outcomeContract:
			turnStartState.start?.kind === "llm" ? turnStartState.start.outcomeContract : undefined,
		processSnapshot: bootstrapped.processSnapshot,
		projectSnapshots: bootstrapped.projectSnapshots,
		resolvedWorkerProcess: process,
		selectedTurnId,
		startRecordId: payload.turnStart.id,
		scopedSettings:
			turnStartState.start?.kind === "llm" ? turnStartState.start.scopedSettings : undefined,
		proposedTurnRecordId: payload.turnStart.proposedTurnRecordId,
		startAccepted: turnStartState.kind === "accepted",
		...(payload.llmPreparation ? { llmPreparation: payload.llmPreparation } : {}),
		treeFile: payload.treePaths.primaryTreeFile,
		workspaceRoot: payload.treePaths.workspaceRoot,
		turnResultMarkdownBySemanticRef: payload.turnResultMarkdownBySemanticRef,
		turnResultMarkdownByProduct: payload.turnResultMarkdownByProduct,
		inspectionProducts: payload.inspectionProducts,
		settings,
		integrationTools: payload.integrationTools ?? [],
		...(payload.iteration ? { iteration: payload.iteration } : {}),
	};
	if (binding.definition.kind === "automatic") {
		return { ...base, kind: "automatic", piAvailable: false };
	}
	if (!isLlmWorkerStartPayload(payload) || bootstrapped.readyPayload.receipt.kind !== "llm") {
		throw new Error(`Selected LLM turn '${selectedTurnId}' lacks LLM bootstrap resources`);
	}
	const preparedTurnStart = bootstrapped.readyPayload.receipt.preparedStart;
	if (!preparedTurnStart)
		throw new Error(`Selected LLM turn '${selectedTurnId}' lacks a prepared tree start`);
	return {
		...base,
		kind: "llm",
		preparedTurnStart,
		piAvailable: false,
	};
}

type WorkerLiveResourcesDeps = {
	instanceId: string;
	piFactory: PiTreeHandleFactory;
	gitOps: RunRootGitOps;
	developmentTools: DevelopmentToolEnvironment;
	scheduler: WorkerRuntimeScheduler;
	sessionSnapshots?: WorkerSessionSnapshotExchange;
	resolveWorkerProcess?: (
		processId: string,
		opts?: { paramsJson?: string | null; stateJson?: string | null },
	) => Promise<ResolvedWorkerProcess | undefined> | ResolvedWorkerProcess | undefined;
	progress(payload: WorkerDiagnosticPayload): void;
	diagnosticTrace(text: string): void;
};

/** Private concrete holder for provisional and active live resources. */
export class WorkerLiveResources {
	#piHandle: PiTreeHandle | null = null;
	#dockerCredentials = new DockerRegistryCredentials();
	#activeTurnAbort: AbortController | null = null;
	#toolPreparationAbort: AbortController | null = null;
	#provisional = new Map<string, BootstrapWorkerRuntimeResult>();

	constructor(private readonly deps: WorkerLiveResourcesDeps) {}

	get piHandle(): PiTreeHandle | null {
		return this.#piHandle;
	}

	async bootstrap(
		payload: WorkerStartPayload,
		settings: WorkerRuntimeSettings,
	): Promise<WorkerBootstrapCompletion> {
		const { id, turnId, proposedTurnRecordId, state } = payload.turnStart;
		if (
			!id?.trim() ||
			!turnId?.trim() ||
			!proposedTurnRecordId?.trim() ||
			payload.processSnapshot.selectedTurnId !== turnId ||
			(state.kind === "accepted" && state.turnRecordId !== proposedTurnRecordId)
		)
			throw new Error("Worker start does not identify the selected turn and its reserved record");
		const toolPreparationAbort = new AbortController();
		this.#toolPreparationAbort = toolPreparationAbort;
		try {
			const bootstrapped = await bootstrapWorkerRuntime({
				instanceId: this.deps.instanceId,
				payload,
				piFactory: this.deps.piFactory,
				gitOps: this.deps.gitOps,
				developmentTools: this.deps.developmentTools,
				configureDockerCredentials: (credentials, enabled) =>
					this.#dockerCredentials.install(credentials, enabled),
				toolPreparationSignal: toolPreparationAbort.signal,
				scheduler: this.deps.scheduler,
				onToolPreparationProgress: (repositoryKey, phase) =>
					this.deps.progress({
						level: "info",
						code: `development_tools.${phase}`,
						message: `${phase === "installing" ? "Installing" : "Verifying"} development tools for ${repositoryKey}`,
						details: { repositoryKey },
					}),
				onToolDiagnosticTrace: this.deps.diagnosticTrace,
				resolveWorkerProcess: this.deps.resolveWorkerProcess,
			});
			const session = prepareSession(bootstrapped, settings);
			if (session.kind === "llm" && session.recoveryVersion && session.startAccepted)
				session.recordedOutcome = await readRetainedOutcome(session);
			this.#provisional.set(session.startRecordId, bootstrapped);
			return {
				session,
				pendingInputs: bootstrapped.pendingInputs,
				readyPayload: bootstrapped.readyPayload,
				...(bootstrapped.credentialRefresh
					? { credentialRefresh: bootstrapped.credentialRefresh }
					: {}),
				diagnostics: bootstrapped.diagnostics,
			};
		} catch (error) {
			this.#dockerCredentials.dispose();
			throw error;
		} finally {
			if (this.#toolPreparationAbort === toolPreparationAbort) this.#toolPreparationAbort = null;
		}
	}

	async activate(startRecordId: string, turnRecordId: string, session: PreparedWorkerSession) {
		if (session.startRecordId !== startRecordId || session.proposedTurnRecordId !== turnRecordId) {
			throw new Error("Accepted turn record id does not match the prepared worker start");
		}
		const activation = this.#provisional.get(startRecordId);
		if (!activation) throw new Error("Prepared worker start activation is unavailable");
		this.#provisional.delete(startRecordId);
		if (session.kind === "llm" && session.recordedOutcome) return { diagnostics: [] };
		const activated = await activatePreparedStart({
			instanceId: this.deps.instanceId,
			piFactory: this.deps.piFactory,
			activation,
		});
		this.#piHandle = activated.piHandle;
		return { diagnostics: activated.diagnostics };
	}

	async uploadSnapshot(
		treeFile: string,
		reason: string,
		metadata: { turnRecordId: string | null; required: boolean; resultPiEntryId?: string | null },
		requestRecovery?: RequestRecovery,
	): Promise<void> {
		if (!this.deps.sessionSnapshots) throw new Error("Session snapshot exchange is unavailable");
		const identity =
			requestRecovery && metadata.turnRecordId && reason === "before_turn_outcome"
				? {
						turnRecordId: metadata.turnRecordId,
						resultPiEntryId: metadata.resultPiEntryId,
						digest: await snapshotDigest(treeFile),
					}
				: undefined;
		if (
			identity &&
			(await requestRecovery?.({ ...identity, operation: "completion" })) === "committed"
		)
			return;
		let lastError: unknown;
		for (let attempt = 1; ; attempt++) {
			try {
				const result = await this.deps.sessionSnapshots.uploadSnapshot(treeFile, reason, {
					turnRecordId: metadata.turnRecordId,
				});
				if (result.kind === "uploaded") return;
				if (!metadata.required) return;
				throw new Error(`Session snapshot upload returned ${result.kind}`);
			} catch (error) {
				lastError = error;
				this.deps.progress({
					level: "warn",
					code: "session_snapshot.upload_failed",
					message: `Session snapshot upload failed: ${error instanceof Error ? error.message : String(error)}`,
					details: {
						attempt,
						reason,
						transport: transportErrorDetails(error),
						...(error instanceof SnapshotUploadError
							? { status: error.status, diagnosticCode: error.code, requestId: error.requestId }
							: {}),
					},
				});
				if (identity && requestRecovery) {
					try {
						const result = await requestRecovery({
							...identity,
							operation: "snapshot",
							...(error instanceof SnapshotUploadError
								? {
										status: error.status,
										diagnosticCode: error.code,
										correlationId: error.requestId,
										retryAfterMs: error.retryAfterMs,
									}
								: {}),
						});
						if (result === "committed") return;
						continue;
					} catch {
						break;
					}
				}
				if (attempt >= 3) break;
				if (error instanceof SnapshotUploadError && error.status < 500 && error.status !== 429)
					break;
				if (attempt < 3) await this.deps.scheduler.sleep(100 * attempt);
			}
		}
		if (!metadata.required) return;
		throw new Error(
			`Mandatory session snapshot upload failed before ${reason}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
			{ cause: lastError },
		);
	}

	async runTurn<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
		if (this.#activeTurnAbort) throw new Error("A selected turn is already active");
		const controller = new AbortController();
		this.#activeTurnAbort = controller;
		try {
			return await operation(controller.signal);
		} finally {
			if (this.#activeTurnAbort === controller) this.#activeTurnAbort = null;
		}
	}

	abortToolPreparation(): boolean {
		if (!this.#toolPreparationAbort) return false;
		this.#toolPreparationAbort.abort();
		return true;
	}

	abortActiveTurn(): boolean {
		if (!this.#activeTurnAbort) return false;
		this.#activeTurnAbort.abort();
		return true;
	}

	async abortTurn(): Promise<void> {
		await this.#piHandle?.abortTurn();
	}

	async cleanup(): Promise<void> {
		this.#dockerCredentials.dispose();
		this.#provisional.clear();
		await this.#piHandle?.close();
		this.#piHandle = null;
		this.deps.gitOps.cleanupRepositoryCredentials?.();
	}
}

/** Reads one credential sample. Values are transient command-result data. */
export async function sampleCredentialFiles(
	descriptor: CredentialRefreshDescriptor,
): Promise<{ values: Record<string, string>; fingerprint: string }> {
	const values: Record<string, string> = {};
	for (const credentialPath of descriptor.declaredCredentialPaths) {
		const json = JSON.parse(await readFile(path.join(descriptor.agentDir, credentialPath), "utf8"));
		if (!json || typeof json !== "object" || Array.isArray(json)) {
			throw new Error(`Credential file '${credentialPath}' must contain a JSON object`);
		}
		if (credentialPath === "auth.json") {
			const selected = (json as Record<string, unknown>)[descriptor.providerId];
			if (selected && typeof selected === "object" && !Array.isArray(selected)) {
				for (const [key, value] of Object.entries(selected as Record<string, unknown>)) {
					if (key === "key" && typeof value === "string") values.apiKey = value;
					else if (["string", "number", "boolean"].includes(typeof value))
						values[key] = String(value);
				}
			}
		} else {
			Object.assign(
				values,
				Object.fromEntries(Object.entries(json).filter(([, value]) => typeof value === "string")),
			);
		}
	}
	const fingerprint = JSON.stringify(
		Object.keys(values)
			.sort()
			.map((key) => [key, values[key]]),
	);
	return { values, fingerprint };
}

import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
	InspectionProduct,
	PreparedTurnStart,
	ProcessInstance,
	ProcessProject,
	ProcessSemanticEntryRefKey,
	TurnStartContinuation,
} from "@leitwerk-dev/domain";
import type { ResolvedWorkerProcess } from "@leitwerk-dev/extension-runtime";
import type { AutomaticTurnDefinition, LlmTurnDefinition } from "@leitwerk-dev/process-sdk";
import type { WorkerReadyPayload, WorkerStartPayload } from "@leitwerk-dev/worker-protocol";
import type { DevelopmentToolEnvironment } from "../development-tool-environment.js";
import type { WorkerDiagnosticPayload } from "../diagnostics.js";
import { DockerRegistryCredentials } from "../docker-registry-credentials.js";
import type { InputItem } from "../input-consumer.js";
import type { PiTreeHandle, PiTreeHandleFactory } from "../pi-adapter.js";
import type { WorkerSessionSnapshotExchange } from "../session-snapshot-exchange.js";
import { transportErrorDetails } from "../transport-error.js";
import { restorePrimaryPathLeaf } from "../turn-tree-planning.js";
import { isLlmWorkerStartPayload } from "../worker-start-payload.js";
import type { RunRootGitOps } from "../workspace/run-root.js";
import type { WorkerRuntimeScheduler } from "./adapters.js";
import {
	type BootstrapWorkerRuntimeResult,
	bootstrapWorkerRuntime,
	type PreparedStartActivation,
} from "./bootstrap.js";
import type { WorkerRuntimeSettings } from "./settings.js";

interface PreparedSessionBase {
	outcomeContract?: Record<string, unknown>;
	scopedSettings?: import("@leitwerk-dev/domain").ScopedSettingsSnapshot;
	processSnapshot: ProcessInstance;
	projectSnapshots: ProcessProject[];
	params: unknown;
	state: unknown;
	runtime: ResolvedWorkerProcess["runtime"];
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
	definition: AutomaticTurnDefinition;
	piAvailable: false;
}

export interface PreparedLlmSession extends PreparedSessionBase {
	kind: "llm";
	definition: LlmTurnDefinition;
	preparedTurnStart: PreparedTurnStart;
	continuation: TurnStartContinuation | null;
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
	payload: WorkerStartPayload,
	bootstrapped: BootstrapWorkerRuntimeResult,
	settings: WorkerRuntimeSettings,
): PreparedWorkerSession {
	const { processSnapshot } = bootstrapped.activation;
	const process = bootstrapped.resolvedWorkerProcess;
	if (!process) throw new Error(`Worker process '${processSnapshot.processId}' is unavailable`);
	const selectedTurnId = payload.turnStart.turnId;
	const definition = process.turns.get(selectedTurnId)?.definition;
	if (definition?.kind !== "automatic" && definition?.kind !== "llm")
		throw new Error(`Selected turn '${selectedTurnId}' is unavailable`);
	const turnStartState = payload.turnStart.state;
	if (turnStartState.kind !== "starting" && turnStartState.kind !== "accepted") {
		throw new Error(`Worker start '${payload.turnStart.id}' has no prepared turn`);
	}
	const preparedKind = turnStartState.start.kind;
	if (
		definition.kind !== preparedKind ||
		payload.turnStart.turnType !== preparedKind ||
		payload.bootstrap.kind !== preparedKind
	) {
		throw new Error(
			`Prepared ${preparedKind} start does not match selected ${definition.kind} turn`,
		);
	}
	const base = {
		outcomeContract:
			turnStartState.start?.kind === "llm" ? turnStartState.start.outcomeContract : undefined,
		processSnapshot,
		projectSnapshots: bootstrapped.projectSnapshots,
		params: process.params,
		state: process.state,
		runtime: process.runtime,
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
	if (definition.kind === "automatic") {
		return { ...base, kind: "automatic", definition, piAvailable: false };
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
		definition,
		preparedTurnStart,
		continuation: payload.turnStart.continuation,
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
	readonly #lifetime = new AbortController();
	#bootstrapping = false;
	#credentialsReleased = false;
	#closingPi?: Promise<void>;
	#provisional: PreparedStartActivation | null = null;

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
			payload.turnStart.instanceId !== this.deps.instanceId ||
			(payload.processSnapshot.currentExecution &&
				payload.processSnapshot.currentExecution.id !== id) ||
			payload.processSnapshot.selectedTurnId !== turnId ||
			(state.kind === "accepted" && state.turnRecordId !== proposedTurnRecordId)
		)
			throw new Error("Worker start does not identify the selected turn and its reserved record");
		this.#lifetime.signal.throwIfAborted();
		if (this.#provisional || this.#piHandle || this.#bootstrapping) {
			throw new Error("Worker already owns a prepared or active session");
		}
		this.#bootstrapping = true;
		try {
			const bootstrapped = await bootstrapWorkerRuntime({
				instanceId: this.deps.instanceId,
				payload,
				piFactory: this.deps.piFactory,
				gitOps: this.deps.gitOps,
				developmentTools: this.deps.developmentTools,
				configureDockerCredentials: (credentials, enabled) =>
					this.#dockerCredentials.install(credentials, enabled),
				signal: this.#lifetime.signal,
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
			this.#provisional = bootstrapped.activation;
			// A factory can finish after a fatal disconnect has released our resources.
			this.#lifetime.signal.throwIfAborted();
			const session = prepareSession(payload, bootstrapped, settings);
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
			await this.cleanup();
			throw error;
		} finally {
			this.#bootstrapping = false;
		}
	}

	async activate(startRecordId: string, turnRecordId: string, session: PreparedWorkerSession) {
		if (session.startRecordId !== startRecordId || session.proposedTurnRecordId !== turnRecordId) {
			throw new Error("Accepted turn record id does not match the prepared worker start");
		}
		const activation = this.#provisional;
		if (
			activation?.turnStart.id !== startRecordId ||
			activation.turnStart.proposedTurnRecordId !== turnRecordId
		) {
			throw new Error("Prepared worker start activation is unavailable");
		}
		this.#provisional = null;
		if (!activation.preparedPi) return { diagnostics: [] };
		this.#piHandle = await activation.preparedPi.open();
		try {
			this.#lifetime.signal.throwIfAborted();
			const diagnostics = await restorePrimaryPathLeaf(
				this.#piHandle,
				activation.processSnapshot,
				activation,
			);
			this.#lifetime.signal.throwIfAborted();
			return { diagnostics };
		} catch (error) {
			await this.#releasePi();
			throw error;
		}
	}

	async uploadSnapshot(
		treeFile: string,
		reason: string,
		metadata: { turnRecordId: string | null; required: boolean },
	): Promise<void> {
		if (!this.deps.sessionSnapshots) throw new Error("Session snapshot exchange is unavailable");
		let lastError: unknown;
		for (let attempt = 1; attempt <= 3; attempt++) {
			this.#lifetime.signal.throwIfAborted();
			try {
				const result = await this.deps.sessionSnapshots.uploadSnapshot(treeFile, reason, {
					turnRecordId: metadata.turnRecordId,
				});
				if (result.kind === "uploaded") return;
				if (!metadata.required) return;
				throw new Error(`Session snapshot upload returned ${result.kind}`);
			} catch (error) {
				this.#lifetime.signal.throwIfAborted();
				lastError = error;
				this.deps.progress({
					level: "warn",
					code: "session_snapshot.upload_failed",
					message: `Session snapshot upload failed: ${error instanceof Error ? error.message : String(error)}`,
					details: { attempt, reason, transport: transportErrorDetails(error) },
				});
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

	abortBootstrap(): void {
		if (this.#bootstrapping) this.#lifetime.abort();
	}

	abortActiveTurn(): boolean {
		if (!this.#activeTurnAbort) return false;
		this.#activeTurnAbort.abort();
		return true;
	}

	async abortTurn(): Promise<void> {
		await this.#piHandle?.abortTurn();
	}

	shutdown(): Promise<void> {
		this.#lifetime.abort();
		this.abortActiveTurn();
		return this.cleanup();
	}

	async cleanup(): Promise<void> {
		try {
			// Remove secrets synchronously even if Pi never finishes closing.
			this.#releaseCredentials();
		} finally {
			await this.#releasePi();
		}
	}

	#releaseCredentials(): void {
		if (this.#credentialsReleased) return;
		this.#credentialsReleased = true;
		try {
			this.#dockerCredentials.dispose();
		} finally {
			this.deps.gitOps.cleanupRepositoryCredentials?.();
		}
	}

	#releasePi(): Promise<void> | undefined {
		const pending = this.#provisional?.preparedPi;
		const active = this.#piHandle;
		this.#provisional = null;
		this.#piHandle = null;
		if (active) this.#closingPi = active.close();
		else if (pending) this.#closingPi = pending.dispose();
		return this.#closingPi;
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

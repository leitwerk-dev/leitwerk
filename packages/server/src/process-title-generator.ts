import { type ProcessInstance, trimToNull } from "@leitwerk-dev/domain";
import {
	type ProcessLaunchPlan,
	type ProcessTitleSourceField,
	parseDurationMs,
} from "@leitwerk-dev/process-sdk";
import { createDurableWsFrame, parseFutureLaunchPayloadJson } from "@leitwerk-dev/protocol";
import type { LeitwerkConfig } from "./config/config-types.js";
import type { RepositoryBundle } from "./db/repositories.js";
import type { ExtensionHost } from "./extensions/extension-host.js";
import { normalizeProcessTitleInput, truncateTextAtWordBoundary } from "./process-launch-plan.js";
import type { Broadcaster } from "./ws/broadcast.js";

/** @internal */
export const TITLE_SYSTEM_PROMPT = `You write concise operator-facing titles for process instances.
Return only the title text.
Keep it short, specific, and easy to scan in a sidebar.
Do not use quotes, markdown, bullets, or prefixes like Title:.`;

const MAX_SOURCE_VALUE_LENGTH = 240;
const MAX_SOURCE_FIELDS = 6;
const MAX_QUEUED_JOBS = 128;
const MAX_STATUS_ENTRIES = 256;

/** @internal */
type ProcessTitleRepos = Pick<RepositoryBundle, "futureExecutions" | "processes">;

/** @internal */
export type ProcessTitleStatus = "pending" | "completed" | "failed";

/** @internal */
export interface ProcessTitleLogger {
	/** @internal */
	warn(message: string, details?: Record<string, unknown>): void;
}

/** @internal */
export interface ProcessTitleGenerator {
	/** @internal */
	queueProcessTitleGeneration(input: {
		/** @internal */
		processId: string;
		/** @internal */
		launchPlan: ProcessLaunchPlan;
		/** @internal */
		launchRunId?: string;
	}): void;
	/** @internal */
	queueFutureExecutionTitleGeneration(input: {
		/** @internal */
		futureExecutionId: string;
		/** @internal */
		launchPlan: ProcessLaunchPlan;
		/** @internal */
		expectedPayloadJson?: string;
	}): void;
	/** @internal */
	getProcessTitleStatus?(processId: string, launchRunId?: string): ProcessTitleStatus | null;
	/** @internal */
	close?(): Promise<void>;
}

/** @internal */
interface ProcessTitleProviderOptions {
	/** @internal */
	timeoutMs?: number;
	/** @internal */
	maxRetries?: number;
	/** @internal */
	maxRetryDelayMs: number;
}

/** @internal */
export type FutureExecutionTitleApplier = (input: {
	/** @internal */
	futureExecutionId: string;
	/** @internal */
	expectedPayloadJson: string;
	/** @internal */
	title: string;
}) => Promise<
	| {
			/** @internal */
			kind: "applied";
	  }
	| {
			/** @internal */
			kind: "applied_with_reaction_error";
			/** @internal */
			error: string;
			/** @internal */
			code: string;
	  }
	| {
			/** @internal */
			kind: "superseded";
	  }
	| {
			/** @internal */
			kind: "failed";
			/** @internal */
			error: string;
	  }
>;

/** @internal */
export interface ProcessTitleGeneratorRuntimeDeps {
	/** @internal */
	generateTitle(input: {
		/** @internal */
		provider: string;
		/** @internal */
		modelId: string;
		/** @internal */
		prompt: string;
		/** @internal */
		maxTokens: number;
		/** @internal */
		providerOptions: ProcessTitleProviderOptions;
	}): Promise<string>;
	/** @internal */
	defer(work: () => void): {
		/** @internal */
		unref?(): void;
	};
	/** @internal */
	schedule(
		work: () => void,
		delayMs: number,
	): {
		/** @internal */
		cancel(): void;
		/** @internal */
		unref?(): void;
	};
}

/** @internal */
export interface ProcessTitleRetryPolicy {
	maxAttempts: number;
	baseDelayMs: number;
	maxDelayMs: number;
}

interface QueuedTitleJob {
	id: number;
	targetKey: string;
	targetKind: "process" | "future_execution";
	processDefinitionId: string;
	processInstanceId: string | null;
	launchRunId: string | null;
	futureExecutionId: string | null;
	expectedPayloadJson: string | null;
	modelProfileId: string;
	prompt: string;
	attemptCount: number;
	maxAttempts: number;
	retry?: { cancel(): void };
}

type GeneratedTitleAttemptResult = { ok: true; title: string } | { ok: false; error: string };

type TitleTargetState =
	| { kind: "ready" }
	| { kind: "superseded" }
	| { kind: "failed"; error: string };

type ApplyGeneratedTitleResult =
	| {
			kind: "applied";
			postCommit?: () => Promise<void>;
	  }
	| { kind: "superseded" }
	| { kind: "failed"; error: string };

/** @internal */
export function normalizeProcessTitle(value: string | null | undefined): string | null {
	const trimmed = trimToNull(value);
	if (!trimmed) {
		return null;
	}
	const withoutPrefix = trimmed
		.replace(/^title\s*[:-]\s*/i, "")
		.replace(/^[•*-]\s*/, "")
		.trim();
	const withoutQuotes = withoutPrefix.replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, "").trim();
	if (!withoutQuotes) {
		return null;
	}
	return normalizeProcessTitleInput(withoutQuotes);
}

function normalizeSourceValue(value: string): string | null {
	const trimmed = trimToNull(value);
	if (!trimmed) {
		return null;
	}
	return truncateTextAtWordBoundary(trimmed.replace(/\s+/g, " "), MAX_SOURCE_VALUE_LENGTH);
}

/** @internal */
export function buildProcessTitleSourceFields(
	launchPlan: ProcessLaunchPlan,
): ProcessTitleSourceField[] {
	const normalized = new Map<string, ProcessTitleSourceField>();
	for (const field of launchPlan.titleSourceFields ?? []) {
		if (normalized.size >= MAX_SOURCE_FIELDS) {
			break;
		}
		const label = trimToNull(field.label) ?? `Field ${normalized.size + 1}`;
		const value = normalizeSourceValue(field.value);
		if (!value) {
			continue;
		}
		const dedupeKey = `${label}\n${value}`;
		if (normalized.has(dedupeKey)) {
			continue;
		}
		normalized.set(dedupeKey, { label, value });
	}
	return [...normalized.values()];
}

/** @internal */
export function buildProcessTitlePrompt(launchPlan: ProcessLaunchPlan): string | null {
	const fields = buildProcessTitleSourceFields(launchPlan);
	if (fields.length === 0) {
		return null;
	}
	const promptLines = [
		`Process id: ${launchPlan.processId}`,
		...(launchPlan.processInput.externalId
			? [`External reference: ${launchPlan.processInput.externalId}`]
			: []),
		"Launcher-defined title source fields:",
		...fields.map((field) => `- ${field.label}: ${field.value}`),
		"",
		"Return a concise title of 3 to 8 words.",
	];
	return promptLines.join("\n");
}

/** @internal */
export function buildProcessTitleRetryPolicy(config: LeitwerkConfig): ProcessTitleRetryPolicy {
	return {
		maxAttempts: Math.max(1, Math.trunc(config.pi.process_title_generation.retry.max_attempts)),
		baseDelayMs: parseDurationMs(config.pi.process_title_generation.retry.base_delay, 5_000),
		maxDelayMs: parseDurationMs(config.pi.process_title_generation.retry.max_delay, 300_000),
	};
}

/** @internal */
export function computeProcessTitleRetryDelayMs(
	attemptCount: number,
	policy: ProcessTitleRetryPolicy,
): number {
	const exponent = Math.max(0, Math.trunc(attemptCount) - 1);
	const scaledDelay = policy.baseDelayMs * 2 ** exponent;
	return Math.max(1, Math.min(policy.maxDelayMs, scaledDelay));
}

class DefaultProcessTitleGenerator implements ProcessTitleGenerator {
	private readonly configuredProfileId: string | null;
	private readonly retryPolicy: ProcessTitleRetryPolicy;
	private readonly readyQueue = new Set<QueuedTitleJob>();
	private readonly activeByTarget = new Map<string, QueuedTitleJob>();
	private readonly processStatuses = new Map<
		string,
		{ launchRunId: string | null; status: ProcessTitleStatus }
	>();
	private nextJobId = 1;
	private runningJobId: number | null = null;
	private draining?: Promise<void>;
	private drainScheduled = false;
	private closed = false;

	constructor(
		private readonly config: LeitwerkConfig,
		private readonly repos: ProcessTitleRepos,
		private readonly broadcaster: Broadcaster,
		private readonly logger: ProcessTitleLogger | undefined,
		private readonly runtime: ProcessTitleGeneratorRuntimeDeps,
		private readonly extensionHost?: ExtensionHost,
		private readonly futureExecutionTitleApplier?: FutureExecutionTitleApplier,
		private readonly refreshLaunchStep?: (processId: string) => void,
		private readonly modelPolicyError?: (processId: string, profileId: string) => string | null,
	) {
		this.configuredProfileId = trimToNull(config.pi.process_title_generation.model_profile);
		this.retryPolicy = buildProcessTitleRetryPolicy(config);
	}

	queueProcessTitleGeneration(input: {
		processId: string;
		launchPlan: ProcessLaunchPlan;
		launchRunId?: string;
	}): void {
		if (this.closed) {
			return;
		}
		const queued = this.buildQueuedJobBase(input.launchPlan);
		if (!queued) {
			if (!input.launchPlan.processInput.title) {
				this.refreshLaunchStep?.(input.processId);
			}
			return;
		}
		this.enqueue({
			targetKey: `process:${input.processId}`,
			targetKind: "process",
			processDefinitionId: queued.processDefinitionId,
			processInstanceId: input.processId,
			launchRunId: input.launchRunId ?? null,
			futureExecutionId: null,
			expectedPayloadJson: null,
			modelProfileId: queued.modelProfileId,
			prompt: queued.prompt,
			maxAttempts: this.retryPolicy.maxAttempts,
		});
	}

	queueFutureExecutionTitleGeneration(input: {
		futureExecutionId: string;
		launchPlan: ProcessLaunchPlan;
		expectedPayloadJson?: string;
	}): void {
		if (this.closed) {
			return;
		}
		const queued = this.buildQueuedJobBase(input.launchPlan);
		if (!queued) {
			return;
		}
		const expectedPayloadJson =
			typeof input.expectedPayloadJson === "string"
				? input.expectedPayloadJson
				: this.repos.futureExecutions.getById(input.futureExecutionId)?.payloadJson;
		if (!expectedPayloadJson) {
			return;
		}
		this.enqueue({
			targetKey: `future:${input.futureExecutionId}`,
			targetKind: "future_execution",
			processDefinitionId: queued.processDefinitionId,
			processInstanceId: null,
			launchRunId: null,
			futureExecutionId: input.futureExecutionId,
			expectedPayloadJson,
			modelProfileId: queued.modelProfileId,
			prompt: queued.prompt,
			maxAttempts: this.retryPolicy.maxAttempts,
		});
	}

	getProcessTitleStatus(processId: string, launchRunId?: string): ProcessTitleStatus | null {
		const pending = this.activeByTarget.get(`process:${processId}`);
		const entry = pending
			? { status: "pending" as const, launchRunId: pending.launchRunId }
			: this.processStatuses.get(processId);
		if (!entry) return null;
		if (launchRunId && entry.launchRunId !== null && entry.launchRunId !== launchRunId) {
			return null;
		}
		return entry.status;
	}

	async close(): Promise<void> {
		this.closed = true;
		for (const job of this.activeByTarget.values()) job.retry?.cancel();
		this.activeByTarget.clear();
		this.readyQueue.clear();
		await this.draining;
	}

	private buildQueuedJobBase(
		launchPlan: ProcessLaunchPlan,
	): { processDefinitionId: string; modelProfileId: string; prompt: string } | null {
		if (normalizeProcessTitleInput(launchPlan.processInput.title) || !this.configuredProfileId) {
			return null;
		}
		const policyError = this.modelPolicyError
			? this.modelPolicyError(launchPlan.processId, this.configuredProfileId)
			: this.config.process_configs?.[launchPlan.processId]?.allowed_model_profiles?.includes(
					this.configuredProfileId,
				) === false;
		if (policyError) {
			this.logger?.warn(
				"Skipping process title generation because the configured model profile is not allowed for this process",
				{
					processId: launchPlan.processId,
					modelProfileId: this.configuredProfileId,
				},
			);
			return null;
		}
		const prompt = buildProcessTitlePrompt(launchPlan);
		if (!prompt) {
			return null;
		}
		return {
			processDefinitionId: launchPlan.processId,
			modelProfileId: this.configuredProfileId,
			prompt,
		};
	}

	private enqueue(input: Omit<QueuedTitleJob, "id" | "attemptCount" | "retry">): void {
		const existing = this.activeByTarget.get(input.targetKey);
		if (existing) {
			this.removeJob(existing);
		}
		if (this.activeByTarget.size >= MAX_QUEUED_JOBS) {
			const victim = [...this.activeByTarget.values()].find(
				(candidate) => candidate.id !== this.runningJobId,
			);
			if (victim) {
				this.finishJob(victim);
				this.logger?.warn("Evicted oldest queued process title job after hitting queue bound", {
					jobId: victim.id,
					targetKind: victim.targetKind,
					processDefinitionId: victim.processDefinitionId,
				});
			}
		}

		const job: QueuedTitleJob = {
			...input,
			id: this.nextJobId++,
			attemptCount: 0,
		};
		this.activeByTarget.set(job.targetKey, job);
		this.readyQueue.add(job);
		if (job.processInstanceId) this.processStatuses.delete(job.processInstanceId);
		this.scheduleDrain();
	}

	private removeJob(job: QueuedTitleJob): void {
		job.retry?.cancel();
		this.activeByTarget.delete(job.targetKey);
		this.readyQueue.delete(job);
	}

	private finishJob(job: QueuedTitleJob, status?: "completed" | "failed"): void {
		this.removeJob(job);
		const id = job.processInstanceId;
		if (!id) return;
		if (status) {
			this.processStatuses.set(id, { launchRunId: job.launchRunId, status });
			if (this.processStatuses.size > MAX_STATUS_ENTRIES) {
				const oldest = this.processStatuses.keys().next().value;
				if (oldest !== undefined) this.processStatuses.delete(oldest);
			}
		}
		this.refreshLaunchStep?.(id);
	}

	private scheduleDrain(): void {
		if (this.closed || this.drainScheduled || this.draining) {
			return;
		}
		this.drainScheduled = true;
		const handle = this.runtime.defer(() => {
			this.drainScheduled = false;
			if (this.closed) {
				return;
			}
			this.draining = this.drain().finally(() => {
				this.draining = undefined;
				if (this.readyQueue.size) this.scheduleDrain();
			});
		});
		handle.unref?.();
	}

	private isJobActive(job: QueuedTitleJob): boolean {
		return this.activeByTarget.get(job.targetKey) === job;
	}

	private async drain(): Promise<void> {
		for (const job of this.readyQueue) {
			this.readyQueue.delete(job);
			this.runningJobId = job.id;
			try {
				await this.performJob(job);
			} catch (error) {
				if (this.isJobActive(job)) this.finishJob(job, "failed");
				this.logger?.warn("Process title generation job failed unexpectedly", {
					jobId: job.id,
					targetKind: job.targetKind,
					processDefinitionId: job.processDefinitionId,
					error: error instanceof Error ? error.message : String(error),
				});
			} finally {
				this.runningJobId = null;
			}
		}
	}

	private async performJob(job: QueuedTitleJob): Promise<void> {
		const targetState = this.getTargetState(job);
		if (targetState.kind !== "ready") {
			this.finishJob(job, targetState.kind === "failed" ? "failed" : undefined);
			return;
		}

		job.attemptCount += 1;
		const generated = await this.generateTitle(job);
		if (!this.isJobActive(job)) {
			return;
		}
		if (!generated.ok) {
			this.handleFailedAttempt(job, generated.error);
			return;
		}

		const applied =
			job.targetKind === "process"
				? this.applyProcessTitle(job, generated.title)
				: await this.applyFutureExecutionTitle(job, generated.title);
		if (!this.isJobActive(job)) return;
		if (applied.kind === "failed") {
			this.handleFailedAttempt(job, applied.error);
			return;
		}
		if (applied.kind === "superseded") return this.finishJob(job);
		this.finishJob(job, "completed");
		await applied.postCommit?.();
	}

	private getTargetState(job: QueuedTitleJob): TitleTargetState {
		if (job.targetKind === "process") {
			if (!job.processInstanceId) {
				return { kind: "failed", error: "Process title job is missing processInstanceId" };
			}
			const process = this.repos.processes.getById(job.processInstanceId);
			if (!process || normalizeProcessTitleInput(process.title)) {
				return { kind: "superseded" };
			}
			return { kind: "ready" };
		}

		if (!job.futureExecutionId) {
			return { kind: "failed", error: "Process title job is missing futureExecutionId" };
		}
		if (!job.expectedPayloadJson) {
			return { kind: "failed", error: "Future-execution title job is missing expectedPayloadJson" };
		}
		const execution = this.repos.futureExecutions.getById(job.futureExecutionId);
		if (execution?.kind !== "launch" || execution.payloadJson !== job.expectedPayloadJson) {
			return { kind: "superseded" };
		}
		const parsedPayload = parseFutureLaunchPayloadJson(execution.payloadJson);
		if (!parsedPayload.ok) {
			return {
				kind: "failed",
				error: parsedPayload.error,
			};
		}
		if (normalizeProcessTitleInput(parsedPayload.value.launchPlan.processInput.title)) {
			return { kind: "superseded" };
		}
		return { kind: "ready" };
	}

	private applyProcessTitle(job: QueuedTitleJob, title: string): ApplyGeneratedTitleResult {
		if (!job.processInstanceId) {
			return { kind: "failed", error: "Process title job is missing processInstanceId" };
		}
		const updated = this.repos.processes.setGeneratedTitleIfBlank(job.processInstanceId, title);
		if (!updated) {
			return { kind: "superseded" };
		}
		return {
			kind: "applied",
			postCommit: async () => {
				this.broadcaster.broadcast(
					createDurableWsFrame({
						type: "process.updated",
						payload: {
							process: { title: updated.title },
							changedFields: ["title"],
						},
						instanceId: updated.id,
					}),
				);
				await this.emitProcessUpdated(updated, ["title"]);
			},
		};
	}

	private async applyFutureExecutionTitle(
		job: QueuedTitleJob,
		title: string,
	): Promise<ApplyGeneratedTitleResult> {
		if (!job.futureExecutionId) {
			return { kind: "failed", error: "Process title job is missing futureExecutionId" };
		}
		if (!job.expectedPayloadJson) {
			return { kind: "failed", error: "Future-execution title job is missing expectedPayloadJson" };
		}
		if (!this.futureExecutionTitleApplier) {
			return { kind: "failed", error: "Future-execution title applier is unavailable" };
		}
		const applied = await this.futureExecutionTitleApplier({
			futureExecutionId: job.futureExecutionId,
			expectedPayloadJson: job.expectedPayloadJson,
			title,
		});
		if (applied.kind === "superseded" || applied.kind === "failed") return applied;
		if (applied.kind === "applied_with_reaction_error") {
			this.logger?.warn("Generated future-execution title committed with a reaction error", {
				futureExecutionId: job.futureExecutionId,
				code: applied.code,
				error: applied.error,
			});
		}
		return { kind: "applied" };
	}

	private async emitProcessUpdated(
		process: ProcessInstance,
		changedFields: readonly string[],
	): Promise<void> {
		try {
			await this.extensionHost?.emit("process_updated", {
				instanceId: process.id,
				process,
				changedFields,
			});
		} catch (error) {
			this.logger?.warn("Process title extension event handler failed", {
				instanceId: process.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	private async generateTitle(job: QueuedTitleJob): Promise<GeneratedTitleAttemptResult> {
		const policyError = this.modelPolicyError?.(job.processDefinitionId, job.modelProfileId);
		if (policyError) return { ok: false, error: policyError };
		const configuredProfile = this.config.pi.model_profiles.find(
			(profile) => profile.id === job.modelProfileId,
		);
		if (!configuredProfile) {
			return {
				ok: false,
				error: `Configured model profile '${job.modelProfileId}' could not be resolved`,
			};
		}

		try {
			const title = await this.runtime.generateTitle({
				provider: configuredProfile.provider,
				modelId: configuredProfile.model_id,
				prompt: job.prompt,
				maxTokens: 48,
				providerOptions: this.getProviderRequestOptions(),
			});
			const normalizedTitle = normalizeProcessTitle(title);
			if (!normalizedTitle) {
				return { ok: false, error: "Title generation returned empty title text" };
			}
			return { ok: true, title: normalizedTitle };
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}

	private getProviderRequestOptions(): {
		timeoutMs?: number;
		maxRetries?: number;
		maxRetryDelayMs: number;
	} {
		const providerRetry = this.config.pi.retry.provider;
		return {
			...(providerRetry.timeout
				? {
						timeoutMs: parseDurationMs(providerRetry.timeout, 0),
					}
				: {}),
			...(providerRetry.max_retries !== null && providerRetry.max_retries !== undefined
				? { maxRetries: providerRetry.max_retries }
				: {}),
			maxRetryDelayMs: parseDurationMs(providerRetry.max_retry_delay ?? "60s", 60_000),
		};
	}

	private handleFailedAttempt(job: QueuedTitleJob, error: string): void {
		if (job.attemptCount >= job.maxAttempts) {
			this.finishJob(job, "failed");
			this.logger?.warn("Process title generation exhausted its retry budget", {
				jobId: job.id,
				targetKind: job.targetKind,
				processDefinitionId: job.processDefinitionId,
				attemptCount: job.attemptCount,
				maxAttempts: job.maxAttempts,
				error,
			});
			return;
		}

		const delayMs = computeProcessTitleRetryDelayMs(job.attemptCount, this.retryPolicy);
		let firedSynchronously = false;
		const timer = this.runtime.schedule(() => {
			firedSynchronously = true;
			job.retry = undefined;
			if (!this.isJobActive(job)) {
				return;
			}
			this.readyQueue.add(job);
			this.scheduleDrain();
		}, delayMs);
		if (!firedSynchronously) {
			job.retry = timer;
			timer.unref?.();
		}
		this.logger?.warn("Process title generation scheduled a retry", {
			jobId: job.id,
			targetKind: job.targetKind,
			processDefinitionId: job.processDefinitionId,
			attemptCount: job.attemptCount,
			maxAttempts: job.maxAttempts,
			delayMs,
			error,
		});
	}
}

/** @internal */
export function createProcessTitleGenerator(options: {
	/** @internal */
	config: LeitwerkConfig;
	/** @internal */
	repos: ProcessTitleRepos;
	/** @internal */
	broadcaster: Broadcaster;
	/** @internal */
	logger?: ProcessTitleLogger;
	/** @internal */
	runtime: Pick<ProcessTitleGeneratorRuntimeDeps, "generateTitle"> &
		Partial<Omit<ProcessTitleGeneratorRuntimeDeps, "generateTitle">>;
	/** @internal */
	extensionHost?: ExtensionHost;
	/** @internal */
	futureExecutionTitleApplier?: FutureExecutionTitleApplier;
	/** @internal */
	refreshLaunchStep?: (processId: string) => void;
	/** Fixed title profile validation at queue and dispatch. @internal */
	modelPolicyError?: (processId: string, profileId: string) => string | null;
}): ProcessTitleGenerator {
	const runtime: ProcessTitleGeneratorRuntimeDeps = {
		defer: (work) => setImmediate(work),
		schedule: (work, delayMs) => {
			const handle = setTimeout(work, delayMs);
			return {
				cancel: () => clearTimeout(handle),
				unref: () => handle.unref?.(),
			};
		},
		...options.runtime,
	};
	return new DefaultProcessTitleGenerator(
		options.config,
		options.repos,
		options.broadcaster,
		options.logger,
		runtime,
		options.extensionHost,
		options.futureExecutionTitleApplier,
		options.refreshLaunchStep,
		options.modelPolicyError,
	);
}

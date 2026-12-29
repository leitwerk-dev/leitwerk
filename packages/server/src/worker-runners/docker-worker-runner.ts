import { mkdirSync } from "node:fs";
import path from "node:path";
import {
	SESSION_TRANSFER_HELPER_ENTRY_PATH,
	SESSION_TRANSFER_HELPER_MOUNT_PATH,
} from "@leitwerk-dev/session-transfer";
import type {
	DockerContainerExit,
	DockerEngineClient,
	DockerMountSpec,
} from "./docker-engine-client.js";
import { isDockerEngineNotFoundError } from "./docker-engine-http-client.js";
import { createFilesystemProcessStateExporter } from "./filesystem-process-state-exporter.js";
import {
	createHelperProcessStateExporter,
	exportHelperEnvironment,
} from "./helper-process-state-exporter.js";
import { boundedKubernetesDiagnostic, sanitizeExceptionClass } from "./kubernetes-manifests.js";
import { UnitExitNotifier } from "./runner-utils.js";
import {
	type IsolatedStartWorkerInput,
	type ProcessStateExporter,
	type ProcessStateExportHelperRelayProvider,
	type ProcessVolume,
	type StopWorkerOptions,
	type WorkerExitInfo,
	type WorkerRunner,
	WorkerStartDiagnosticError,
	type WorkerUnit,
	type WorkerUnitDescriptor,
	type WorkerUnitRef,
} from "./types.js";
import {
	buildExportHelperLabels,
	buildWorkerUnitLabels,
	managedExportHelperLabelSelector,
	managedWorkerLabelSelector,
	parseWorkerUnitIdentity,
} from "./worker-labels.js";

/** @internal */
export type DockerProcessVolumeMode = "bind" | "named_volume";

/** @internal */
export interface DockerProcessVolumeOptions {
	mode: DockerProcessVolumeMode;
	/** Host root for per-process bind mounts (bind mode). @internal */
	hostRoot: string;
	/** Mount path injected into worker containers. @internal */
	mountPath: string;
	/** Prefix for named volumes (named_volume mode). @internal */
	namedVolumePrefix?: string;
}

/** @internal */
export interface DockerWorkerRunnerOptions {
	engine: DockerEngineClient;
	volume: DockerProcessVolumeOptions;
	/** Shared private network attached to every worker container. @internal */
	defaultNetwork: string;
	/** Exact isolation used for Docker-requiring processes. Omit to make them unavailable. @internal */
	privateDaemonIsolation?: "privileged" | "sysbox-runc";
	/** Host CA bundle mounted read-only into workers and export helpers. @internal */
	serverCaFile?: string;
	/** Stable internal URL used by named-volume export helpers. @internal */
	serverUrl?: string;
	/** Trusted image containing the bundled session-transfer helper entrypoint. @internal */
	exporterImage?: string;
	/** Server-owned relay registry used by named-volume export helpers. @internal */
	helperRelays?: ProcessStateExportHelperRelayProvider;
}

const DEFAULT_NAMED_VOLUME_PREFIX = "leitwerk-process-";
const NANO_CPUS_PER_CPU = 1_000_000_000;
const PRIVATE_DOCKER_ENV = "LEITWERK_PRIVATE_DOCKER";
const PROCESS_VOLUME_MOUNT_PATH_ENV = "LEITWERK_PROCESS_VOLUME_MOUNT_PATH";
const WORKER_SERVER_CA_MOUNT_PATH = "/leitwerk/server-ca.pem";

/** Replaces characters Docker rejects in container names. */
function sanitizeNameSegment(value: string): string {
	const cleaned = value.replace(/[^a-zA-Z0-9_.-]/g, "-");
	return cleaned.length > 0 ? cleaned : "x";
}

function containerName(instanceId: string, workerId: string): string {
	return `leitwerk-worker-${sanitizeNameSegment(instanceId)}-${sanitizeNameSegment(workerId)}`;
}

function toEnvList(env: Record<string, string>): string[] {
	return Object.entries(env).map(([key, value]) => `${key}=${value}`);
}

function parseCpuToNanoCpus(cpu: string | undefined): number | undefined {
	if (cpu === undefined) {
		return undefined;
	}
	const parsed = Number.parseFloat(cpu);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return undefined;
	}
	return Math.round(parsed * NANO_CPUS_PER_CPU);
}

const MEMORY_SUFFIX_MULTIPLIERS: ReadonlyArray<[string, number]> = [
	["Gi", 1024 ** 3],
	["Mi", 1024 ** 2],
	["Ki", 1024],
	["G", 1000 ** 3],
	["M", 1000 ** 2],
	["K", 1000],
	["g", 1024 ** 3],
	["m", 1024 ** 2],
	["k", 1024],
	["b", 1],
	["B", 1],
];

function parseMemoryToBytes(memory: string | undefined): number | undefined {
	if (memory === undefined) {
		return undefined;
	}
	const trimmed = memory.trim();
	for (const [suffix, multiplier] of MEMORY_SUFFIX_MULTIPLIERS) {
		if (trimmed.endsWith(suffix)) {
			const value = Number.parseFloat(trimmed.slice(0, -suffix.length));
			if (!Number.isFinite(value) || value <= 0) {
				return undefined;
			}
			return Math.round(value * multiplier);
		}
	}
	const bytes = Number.parseInt(trimmed, 10);
	return Number.isFinite(bytes) && bytes > 0 ? bytes : undefined;
}

function mapExit(info: DockerContainerExit): WorkerExitInfo {
	return {
		exitCode: Number.isFinite(info.statusCode) ? info.statusCode : null,
		signal: info.signal ?? null,
		...(info.oomKilled !== undefined ? { oomKilled: info.oomKilled } : {}),
		...(info.error !== undefined ? { reason: info.error } : {}),
	};
}

/**
 * Docker Engine API {@link ProcessVolume} / {@link WorkerRunner}.
 *
 * Container-per-process, labelled for adoption, bind- or named-volume backed.
 * The server never reads the volume; it only injects the mount. Physical
 * container exits are observed via the engine's wait call and mapped into the
 * supervisor's existing failure paths through `onExit`.
 */
const TRANSIENT_DOCKER_ERROR_CODES = new Set([
	"ECONNRESET",
	"ETIMEDOUT",
	"ECONNREFUSED",
	"EAI_AGAIN",
	"EPIPE",
]);

function isRetryableDockerStartError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const code = "code" in error && typeof error.code === "string" ? error.code.trim() : undefined;
	if (code && TRANSIENT_DOCKER_ERROR_CODES.has(code)) {
		return true;
	}
	const statusCode =
		"statusCode" in error && typeof error.statusCode === "number" ? error.statusCode : undefined;
	if (statusCode !== undefined) {
		if (statusCode === 408 || statusCode === 429 || statusCode >= 500) {
			return true;
		}
		return false;
	}
	return false;
}

function toDockerStartDiagnosticError(
	error: unknown,
	options: {
		phase: "volume_provisioning" | "container_start";
		providerReason: string;
		fallbackMessage: string;
		sensitiveValues?: readonly string[];
	},
): WorkerStartDiagnosticError {
	if (error instanceof WorkerStartDiagnosticError) return error;
	const detail = error instanceof Error ? error.message : options.fallbackMessage;
	return new WorkerStartDiagnosticError(
		boundedKubernetesDiagnostic(detail, options.sensitiveValues),
		error,
		{
			phase: options.phase,
			exceptionClass: sanitizeExceptionClass(error),
			providerReason: options.providerReason,
			retryable: isRetryableDockerStartError(error),
		},
	);
}

/** @internal */
export function createDockerWorkerRunner(options: DockerWorkerRunnerOptions): {
	/** @internal */
	runner: WorkerRunner<IsolatedStartWorkerInput>;
	/** @internal */
	volume: ProcessVolume;
	/** @internal */
	exporter: ProcessStateExporter;
} {
	if (
		options.volume.mode === "named_volume" &&
		(!options.serverUrl || !options.exporterImage || !options.helperRelays)
	) {
		throw new Error("Docker named-volume transfer exporter is not configured");
	}
	const { engine } = options;
	const mountPath = options.volume.mountPath;
	const namedVolumePrefix = options.volume.namedVolumePrefix ?? DEFAULT_NAMED_VOLUME_PREFIX;
	function volumeId(instanceId: string): string {
		if (options.volume.mode === "named_volume") {
			return `${namedVolumePrefix}${instanceId}`;
		}
		return path.join(options.volume.hostRoot, instanceId);
	}

	async function releaseManagedStorage(instanceId: string): Promise<void> {
		if (options.volume.mode === "named_volume") {
			await engine.removeVolume(volumeId(instanceId));
		}
		// Bind mounts are retained on the host filesystem; retention/GC of the
		// host directory is an operator concern, not a runner action.
	}

	const volume: ProcessVolume = {
		async ensure(instanceId) {
			const id = volumeId(instanceId);
			try {
				if (options.volume.mode === "named_volume") {
					await engine.ensureVolume(id);
				} else {
					mkdirSync(id, { recursive: true });
				}
			} catch (error) {
				throw toDockerStartDiagnosticError(error, {
					phase: "volume_provisioning",
					providerReason: "docker_volume_failed",
					fallbackMessage: "Docker volume setup failed",
				});
			}
			return { instanceId, id, mountPath };
		},
		release: releaseManagedStorage,
		deleteProcessResources: releaseManagedStorage,
	};

	const exitNotifier = new UnitExitNotifier();
	const watched = new Set<string>();
	const stopPromises = new Map<string, Promise<void>>();

	function stopAndRemove(ref: WorkerUnitRef, opts: StopWorkerOptions): Promise<void> {
		const existing = stopPromises.get(ref.unitId);
		if (existing) return existing;
		const operation = Promise.resolve()
			.then(async () => {
				const timeoutSeconds = Math.max(0, Math.ceil(opts.graceMs / 1000));
				try {
					await engine.stopContainer(ref.unitId, { timeoutSeconds });
				} catch (error) {
					if (!isDockerEngineNotFoundError(error)) throw error;
				}
				try {
					await engine.removeContainer(ref.unitId, { force: true });
				} catch (error) {
					if (!isDockerEngineNotFoundError(error)) throw error;
				}
			})
			.finally(() => stopPromises.delete(ref.unitId));
		stopPromises.set(ref.unitId, operation);
		return operation;
	}

	function applyServerCa(mounts: DockerMountSpec[], env: Record<string, string>): void {
		if (options.serverCaFile) {
			mounts.push({
				source: options.serverCaFile,
				target: WORKER_SERVER_CA_MOUNT_PATH,
				readOnly: true,
			});
			env.NODE_EXTRA_CA_CERTS = WORKER_SERVER_CA_MOUNT_PATH;
		}
	}

	function watchForExit(unitId: string): void {
		if (watched.has(unitId)) return;
		watched.add(unitId);
		engine
			.waitContainer(unitId)
			.then((exit) => exitNotifier.fireExit(unitId, mapExit(exit)))
			.catch(() =>
				exitNotifier.fireExit(unitId, { exitCode: null, signal: null, reason: "wait_failed" }),
			)
			.finally(() => watched.delete(unitId));
	}

	const runner: WorkerRunner<IsolatedStartWorkerInput> = {
		async start(input: IsolatedStartWorkerInput, observer) {
			observer?.report("preparing_runtime");
			const volume = input.volume;
			const labels = buildWorkerUnitLabels({
				instanceId: input.instanceId,
				workerId: input.workerId,
				serverEpoch: input.serverEpoch,
			});
			const mounts: DockerMountSpec[] = [{ source: volume.id, target: volume.mountPath }];
			const env: Record<string, string> = {
				...input.env,
				[PROCESS_VOLUME_MOUNT_PATH_ENV]: volume.mountPath,
			};
			applyServerCa(mounts, env);
			const isolation = input.docker ? options.privateDaemonIsolation : undefined;
			if (input.docker && !isolation) {
				const message = `Cannot start Docker-requiring process ${input.instanceId}: docker.private_daemon is not configured`;
				throw new WorkerStartDiagnosticError(message, new Error(message), {
					phase: "storage_configuration",
					exceptionClass: "Error",
					providerReason: "docker_runtime_unavailable",
					retryable: false,
				});
			}
			if (input.docker) env[PRIVATE_DOCKER_ENV] = "1";
			const privileged = isolation === "privileged";
			const sysbox = isolation === "sysbox-runc";
			const sensitiveValues = Object.values(env);
			observer?.report("allocating_runtime");
			let id: string;
			try {
				const created = await engine.createContainer({
					name: containerName(input.instanceId, input.workerId),
					image: input.image.reference,
					env: toEnvList(env),
					labels,
					mounts,
					networkMode: options.defaultNetwork,
					privileged,
					...(sysbox ? { runtime: "sysbox-runc" } : {}),
					nanoCpus: parseCpuToNanoCpus(input.resources?.cpu),
					memoryBytes: parseMemoryToBytes(input.resources?.memory),
				});
				id = created.id;
				observer?.report("starting_runtime");
				await engine.startContainer(id);
			} catch (error) {
				throw toDockerStartDiagnosticError(error, {
					phase: "container_start",
					providerReason: "docker_container_start_failed",
					fallbackMessage: "Docker container start failed",
					sensitiveValues,
				});
			}
			const ref: WorkerUnitRef = {
				instanceId: input.instanceId,
				workerId: input.workerId,
				unitId: id,
			};
			watchForExit(id);
			return exitNotifier.wrapUnit(ref, ref.unitId, {
				replacementHandoff: "stop-before-replacement",
			});
		},
		async stop(ref: WorkerUnitRef, opts: StopWorkerOptions) {
			await stopAndRemove(ref, opts);
			// Container removal is the replacement handoff boundary. The process volume,
			// including private daemon state, remains available to the replacement.
		},
		async list(): Promise<WorkerUnitDescriptor[]> {
			const summaries = await engine.listContainers({
				labels: managedWorkerLabelSelector(),
			});
			const descriptors: WorkerUnitDescriptor[] = [];
			for (const summary of summaries) {
				const identity = parseWorkerUnitIdentity(summary.labels);
				if (!identity) {
					continue;
				}
				descriptors.push({
					instanceId: identity.instanceId,
					workerId: identity.workerId,
					unitId: summary.id,
					observedState: "running",
				});
			}
			return descriptors;
		},
		async adopt(descriptor: WorkerUnitDescriptor): Promise<WorkerUnit> {
			const inspect = await engine.inspectContainer(descriptor.unitId);
			const identity = parseWorkerUnitIdentity(inspect.labels);
			if (
				!identity ||
				identity.instanceId !== descriptor.instanceId ||
				identity.workerId !== descriptor.workerId
			) {
				throw new Error(`Cannot adopt worker unit ${descriptor.unitId}: labels changed`);
			}
			if (!inspect.running) {
				throw new Error(`Cannot adopt worker unit ${descriptor.unitId}: not running`);
			}
			const ref: WorkerUnitRef = {
				instanceId: descriptor.instanceId,
				workerId: descriptor.workerId,
				unitId: descriptor.unitId,
			};
			watchForExit(descriptor.unitId);
			return exitNotifier.wrapUnit(ref, ref.unitId, {
				replacementHandoff: "stop-before-replacement",
			});
		},
	};

	const exporterServerUrl = options.serverUrl ?? "";
	const exporterImage = options.exporterImage ?? "";
	const helperRelays = options.helperRelays as ProcessStateExportHelperRelayProvider;
	const exporter =
		options.volume.mode === "bind"
			? createFilesystemProcessStateExporter({
					allowedRoots: [options.volume.hostRoot],
					resolveSource: async (instanceId) => {
						const { id } = await volume.ensure(instanceId);
						return {
							workspaceRoot: path.join(id, "workspace"),
							sessionFile: path.join(id, "tree", "primary.jsonl"),
						};
					},
				})
			: createHelperProcessStateExporter({
					volume,
					helperRelays,
					async launch(input) {
						const mounts: DockerMountSpec[] = ["workspace", "tree"].map((volumeSubpath) => ({
							source: input.volume.id,
							target: path.posix.join(SESSION_TRANSFER_HELPER_MOUNT_PATH, volumeSubpath),
							readOnly: true,
							volumeSubpath,
						}));
						const env = exportHelperEnvironment({
							serverUrl: exporterServerUrl,
							exportId: input.exportId,
							credential: input.credential,
						});
						applyServerCa(mounts, env);
						const created = await engine.createContainer({
							name: sanitizeNameSegment(input.name),
							image: exporterImage,
							command: ["node", SESSION_TRANSFER_HELPER_ENTRY_PATH],
							env: toEnvList(env),
							labels: buildExportHelperLabels({
								instanceId: input.instanceId,
								exportId: input.exportId,
							}),
							mounts,
							networkMode: options.defaultNetwork,
							privileged: false,
						});
						try {
							await engine.startContainer(created.id);
						} catch (error) {
							try {
								await engine.removeContainer(created.id, { force: true });
							} catch (cleanupError) {
								if (!isDockerEngineNotFoundError(cleanupError)) throw cleanupError;
							}
							throw error;
						}
						return {
							wait: async () => {
								const exit = await engine.waitContainer(created.id);
								return { exitCode: exit.statusCode, reason: exit.error };
							},
							remove: async () => {
								try {
									await engine.removeContainer(created.id, { force: true });
								} catch (error) {
									if (!isDockerEngineNotFoundError(error)) throw error;
								}
							},
						};
					},
					async reconcileHelpers() {
						const helpers = await engine.listContainers({
							labels: managedExportHelperLabelSelector(),
						});
						await Promise.all(
							helpers.map(async (helper) => {
								try {
									await engine.removeContainer(helper.id, { force: true });
								} catch (error) {
									if (!isDockerEngineNotFoundError(error)) throw error;
								}
							}),
						);
					},
				});
	return { runner, volume, exporter };
}

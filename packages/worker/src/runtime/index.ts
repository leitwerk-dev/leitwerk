import { redactInspectionEvidence } from "@leitwerk-dev/domain";
import type { ServerToWorkerMessage } from "@leitwerk-dev/worker-protocol";
import { MiseDevelopmentToolEnvironment } from "../development-tool-environment.js";
import { deliverBatch } from "../input-consumer.js";
import type { WorkerIpc } from "../ipc.js";
import { createPiEventReporter } from "../pi-event-reporter.js";
import { WorkerIntegrationToolBridge, WorkerQuestionBridge } from "../replaying-request-bridge.js";
import { resolveRootEntryIdFromHandle } from "../turn-tree-planning.js";
import { createWorkerIpcReporter } from "../worker-ipc-reporter.js";
import { createCheckoutTool } from "../workspace/checkout-tool.js";
import type { WorkerRuntimeOptions, WorkerRuntimeTimer } from "./adapters.js";
import { sampleCredentialFiles, WorkerLiveResources } from "./bootstrap-session.js";
import {
	extractDockerRegistrySecretValues,
	extractSecretValuesFromPayload,
	redactSecrets,
} from "./failure-policy.js";
import {
	createInitialWorkerRuntimeState,
	reduceWorkerRuntime,
	type WorkerRuntimeCommand,
	type WorkerRuntimeEvent,
	type WorkerRuntimeOutput,
	type WorkerRuntimeStateMachine,
	type WorkerTimerName,
} from "./lifecycle-reducer.js";
import { resolveWorkerRuntimeSettings } from "./settings.js";
import { executeSelectedTurn } from "./turn-execution.js";
import { createRecoveryBridge } from "./turn-recovery.js";

export {
	nodeWorkerRuntimeScheduler,
	type ResultImageToolFactory,
	type WorkerRuntimeAdapters,
	type WorkerRuntimeConfig,
	type WorkerRuntimeOptions,
	type WorkerRuntimeScheduler,
} from "./adapters.js";

/** @internal */
export interface WorkerRuntime {
	start(): Promise<void>;
	stop(reason: string): Promise<void>;
}

/** One non-reentrant driver around the pure runtime reducer. @internal */
export function createWorkerRuntime(options: WorkerRuntimeOptions): WorkerRuntime {
	const { config, adapters } = options;
	const sampleCredentials = adapters.sampleCredentials ?? sampleCredentialFiles;
	const ipc: WorkerIpc = adapters.transport;
	const deliveredSecrets = new Set<string>();
	const inspectionSecrets = new Set<string>();
	const redactInspectionText = (text: string) =>
		redactSecrets(
			text,
			[...inspectionSecrets].sort((a, b) => b.length - a.length),
		);
	const redact = (text: string) =>
		redactSecrets(
			text,
			[...deliveredSecrets].sort((a, b) => b.length - a.length),
		);
	function redactValue<T>(value: T): T {
		if (deliveredSecrets.size === 0) return value;
		if (typeof value === "string") return redact(value) as T;
		if (Array.isArray(value)) return value.map(redactValue) as T;
		if (value && typeof value === "object")
			return Object.fromEntries(
				Object.entries(value).map(([key, item]) => [key, redactValue(item)]),
			) as T;
		return value;
	}
	const emitExtensionEvent = (event: string, payload: unknown) =>
		adapters.extensionEvents?.emit(event, redactValue(payload));
	const writeStderr = (text: string) => adapters.stderr?.write(`${redact(text)}\n`);
	const queue: WorkerRuntimeEvent[] = [];
	const timers = new Map<WorkerTimerName, WorkerRuntimeTimer>();
	let state: WorkerRuntimeStateMachine = createInitialWorkerRuntimeState();
	let draining = false;
	let started = false;
	let invariantQueued = false;
	const { promise: closed, resolve: resolveClosed } = Promise.withResolvers<void>();
	let closing: Promise<void> | undefined;

	const reporter = createWorkerIpcReporter({
		instanceId: config.instanceId,
		workerId: config.workerId,
		now: () => adapters.scheduler.now(),
		send: (message) => ipc.send(redactValue(message)),
		emitExtensionEvent,
	});
	const recovery = createRecoveryBridge(reporter, adapters.scheduler);
	const questionBridge = new WorkerQuestionBridge(reporter);
	const integrationToolBridge = new WorkerIntegrationToolBridge(reporter);
	const reportInspection = (
		capture: unknown,
		turnRecordId: string,
		selectedTurnId: string | null,
	) => {
		reporter.project({
			kind: "protocol",
			type: "worker.event",
			payload: {
				eventType: "execution.inspection",
				selectedTurnId,
				data: { turnRecordId, capture: redactInspectionEvidence(capture, redactInspectionText) },
			},
		});
	};

	let dispatch: (event: WorkerRuntimeEvent) => void;
	const piEvents = createPiEventReporter({
		reporter,
		emitExtensionEvent,
		getCurrentSelectedTurnId: () => state.session?.selectedTurnId ?? null,
		getCurrentTurnRecordId: () => (state.phase.kind === "active" ? state.phase.turnRecordId : null),
		reportInspection(capture, turnRecordId) {
			reportInspection(capture, turnRecordId, state.session?.selectedTurnId ?? null);
		},
		getSessionTainted: () => state.sessionTainted,
		onLifecycleObservation(kind) {
			dispatch({ kind });
		},
	});
	const resources = new WorkerLiveResources({
		instanceId: config.instanceId,
		piFactory: adapters.piFactory,
		gitOps: adapters.gitOps,
		developmentTools: adapters.developmentTools ?? new MiseDevelopmentToolEnvironment(),
		scheduler: adapters.scheduler,
		sessionSnapshots: adapters.sessionSnapshots,
		resolveWorkerProcess: adapters.resolveWorkerProcess,
		progress(payload) {
			reporter.workerTrace(payload, state.session?.selectedTurnId ?? null);
		},
		diagnosticTrace(text) {
			reporter.project({ kind: "protocol", type: "worker.diagnostic_trace", payload: { text } });
		},
	});

	const invariant = (error: unknown): void => {
		if (invariantQueued || state.phase.kind === "exited") return;
		invariantQueued = true;
		queue.push({ kind: "invariant_failed", error });
		if (!draining) drain();
	};

	const complete = (event: WorkerRuntimeEvent): void => dispatch(event);
	const launch = (command: WorkerRuntimeCommand): void => {
		switch (command.kind) {
			case "arm_timer": {
				const existing = timers.get(command.name);
				if (existing) adapters.scheduler.clearTimeout(existing);
				const handle = adapters.scheduler.setTimeout(() => {
					timers.delete(command.name);
					complete({ kind: "timer_fired", name: command.name, correlation: command.correlation });
				}, command.delayMs);
				timers.set(command.name, handle);
				return;
			}
			case "cancel_timer": {
				const timer = timers.get(command.name);
				if (timer) adapters.scheduler.clearTimeout(timer);
				timers.delete(command.name);
				return;
			}
			case "close_transport":
				for (const timer of timers.values()) adapters.scheduler.clearTimeout(timer);
				timers.clear();
				closing = ipc.stop({ waitForPeer: command.waitForPeer }) || undefined;
				if (closing) void closing.then(resolveClosed, () => resolveClosed());
				else resolveClosed();
				return;
			case "exit":
				if (closing) void closed.then(() => adapters.exit(command.code));
				else adapters.exit(command.code);
				return;
			case "bootstrap":
				void Promise.resolve()
					.then(() => adapters.beforeTurnBootstrap?.(command.payload.turnStart.turnId))
					.then(() =>
						resources.bootstrap(
							command.payload,
							resolveWorkerRuntimeSettings(config, command.payload),
						),
					)
					.then((completion) =>
						complete({
							kind: "bootstrap_succeeded",
							startRecordId: command.startRecordId,
							completion,
						}),
					)
					.catch((error) =>
						complete({
							kind: "bootstrap_failed",
							startRecordId: command.startRecordId,
							error,
							payload: command.payload,
						}),
					);
				return;
			case "activate":
				void resources
					.activate(command.startRecordId, command.turnRecordId, command.session)
					.then((result) => {
						if (resources.piHandle) piEvents.attach(resources.piHandle);
						complete({
							kind: "activation_succeeded",
							startRecordId: command.startRecordId,
							turnRecordId: command.turnRecordId,
							...result,
						});
					})
					.catch((error) =>
						complete({
							kind: "activation_failed",
							startRecordId: command.startRecordId,
							turnRecordId: command.turnRecordId,
							error,
						}),
					);
				return;
			case "deliver_inputs": {
				const handle = resources.piHandle;
				if (!handle) {
					complete({
						kind: "input_delivery_failed",
						headSequence: command.headSequence,
						error: new Error("Input delivery requires an active Pi handle"),
					});
					return;
				}
				void deliverBatch(handle, [...command.inputs], command.piTurnActive)
					.then((delivered) => {
						const prompted = delivered.some((item) => item.deliveryMode === "prompt");
						complete({
							kind: "inputs_delivered",
							headSequence: command.headSequence,
							delivered,
							...(prompted
								? {
										meta: {
											currentPrimaryPathLeafId: handle.getLeafId(),
											rootEntryId: resolveRootEntryIdFromHandle(handle),
										},
									}
								: {}),
						});
					})
					.catch((error) =>
						complete({ kind: "input_delivery_failed", headSequence: command.headSequence, error }),
					);
				return;
			}
			case "execute_turn":
				void resources
					.runTurn((signal) =>
						executeSelectedTurn({
							session: command.session,
							requestRecovery: command.session.kind === "llm" ? recovery.request : undefined,
							requestQuestions: (request) => questionBridge.request(request),
							integrationTools: [
								...integrationToolBridge.createTools(
									command.session.integrationTools,
									command.turnRecordId,
								),
								...(command.session.resolvedWorkerProcess.runtime?.repositoryCheckout ===
								"on_demand"
									? [
											createCheckoutTool(
												command.session.workspaceRoot,
												command.session.processSnapshot.id,
												command.session.projectSnapshots,
												adapters.gitOps,
												command.session.resolvedWorkerProcess.runtime?.repositorySubmodules ===
													"best_effort"
													? { signal }
													: undefined,
											),
										]
									: []),
							],
							piHandle: resources.piHandle,
							turnRecordId: command.turnRecordId,
							targetedInputs: command.targetedInputs,
							scheduler: adapters.scheduler,
							resultImageTools: adapters.resultImageTools,
							signal,
							emit(emission) {
								if (emission.kind === "inspection") {
									reportInspection(
										emission.capture,
										emission.turnRecordId,
										command.session.selectedTurnId,
									);
								} else if (emission.kind === "session_tainted") {
									complete({ kind: "session_tainted", reason: emission.reason });
								} else if (emission.kind === "trace") {
									reporter.workerTrace(emission.payload, command.session.selectedTurnId);
								} else if (emission.kind === "progress") {
									reporter.workerEvent(
										"turn.progress",
										{ turnRecordId: emission.turnRecordId, report: emission.report },
										command.session.selectedTurnId,
									);
								} else if (emission.kind === "prepared") {
									reporter.workerEvent(
										"turn.prepared",
										{ turnRecordId: emission.turnRecordId, data: emission.data },
										command.session.selectedTurnId,
									);
								} else reporter.workerError(emission.payload, command.session.selectedTurnId);
							},
						}),
					)
					.then((result) =>
						complete({ kind: "turn_completed", turnRecordId: command.turnRecordId, result }),
					)
					.catch((error) =>
						complete({ kind: "turn_defect", turnRecordId: command.turnRecordId, error }),
					);
				return;
			case "reconcile_terminal": {
				const { turnRecordId, resultPiEntryId } = command;
				void recovery.request({ operation: "terminal", turnRecordId, resultPiEntryId }).then(
					(result) =>
						complete({
							kind: "terminal_reconciled",
							turnRecordId,
							committed: result === "committed",
						}),
					(error) => {
						if (
							state.work.publication.kind === "terminal_pending_ack" &&
							state.work.publication.terminal.payload.turnRecordId === turnRecordId
						)
							complete({ kind: "transport_failed", error });
					},
				);
				return;
			}
			case "upload_snapshot":
				void resources
					.uploadSnapshot(
						command.treeFile,
						command.point,
						command,
						state.session?.kind === "llm" ? recovery.request : undefined,
					)
					.then(() =>
						complete({
							kind: "snapshot_succeeded",
							point: command.point,
							turnRecordId: command.turnRecordId,
						}),
					)
					.catch((error) =>
						complete({
							kind: "snapshot_failed",
							point: command.point,
							turnRecordId: command.turnRecordId,
							error,
						}),
					);
				return;
			case "sample_credentials":
				void sampleCredentials(command.descriptor)
					.then((sample) => {
						for (const value of Object.values(sample.values))
							if (value) inspectionSecrets.add(value);
						complete({
							kind: "credential_sampled",
							providerId: command.descriptor.providerId,
							...sample,
						});
					})
					.catch((error) =>
						complete({
							kind: "credential_sample_failed",
							providerId: command.descriptor.providerId,
							error,
						}),
					);
				return;
			case "cleanup":
				void resources
					.cleanup()
					.then(() => complete({ kind: "cleanup_succeeded" }))
					.catch((error) => complete({ kind: "cleanup_failed", error }));
		}
	};

	const processOutput = (output: WorkerRuntimeOutput): void => {
		if (output.kind === "protocol") {
			reporter.project(output);
			return;
		}
		if (output.kind === "extension") {
			const payload =
				output.event === "worker.handle_ready"
					? {
							instanceId: config.instanceId,
							workerId: config.workerId,
							...(output.payload as object),
						}
					: output.payload;
			emitExtensionEvent(output.event, payload);
			return;
		}
		if (output.kind === "diagnostic") {
			reporter.workerTrace(output.payload, state.session?.selectedTurnId ?? null);
			if (output.stderr) writeStderr(output.stderr);
			return;
		}
		if (output.kind === "stderr") writeStderr(output.message);
		else launch(output);
	};

	function drain(): void {
		if (draining) return;
		draining = true;
		try {
			while (queue.length > 0) {
				const event = queue.shift();
				if (!event) continue;
				if (event.kind === "invariant_failed") invariantQueued = false;
				let reduction: ReturnType<typeof reduceWorkerRuntime>;
				try {
					reduction = reduceWorkerRuntime(state, event);
				} catch (error) {
					invariant(error);
					continue;
				}
				state = reduction.state;
				for (const output of reduction.outputs) {
					try {
						processOutput(output);
					} catch (error) {
						invariant(error);
						break;
					}
				}
			}
		} finally {
			draining = false;
			if (queue.length > 0) drain();
		}
	}

	dispatch = (event) => {
		queue.push(event);
		drain();
	};

	const receive = (message: ServerToWorkerMessage): void => {
		if (message.type === "worker.start") {
			for (const secret of extractSecretValuesFromPayload(message.payload))
				inspectionSecrets.add(secret);
			for (const secret of extractDockerRegistrySecretValues(message.payload))
				deliveredSecrets.add(secret);
		}
		if (message.type === "worker.recovery_decision") {
			recovery.handle(message.payload);
			return;
		}
		if (message.type === "worker.integration_tool_result") {
			integrationToolBridge.handle(message);
			return;
		}
		if (message.type === "worker.question_response") {
			questionBridge.handle(message);
			return;
		}
		if (message.type === "worker.abort_turn") {
			if (state.phase.kind === "init" || state.phase.kind === "waiting_for_start") return;
			recovery.stop();
			if (!resources.abortActiveTurn()) void resources.abortTurn();
			dispatch({ kind: "operator_abort_observed" });
			return;
		}
		if (message.type === "worker.stop") {
			if (message.payload.reason === "recovery_backoff") recovery.stop();
			else recovery.drain();
			resources.abortToolPreparation();
		}
		dispatch({ kind: "server_message", message });
	};

	return {
		async start() {
			if (started) throw new Error("Worker runtime already started");
			started = true;
			ipc.onMessage(receive);
			ipc.onError((error) => dispatch({ kind: "transport_failed", error }));
			ipc.onConnect?.(() => {
				dispatch({ kind: "transport_connected" });
				questionBridge.replay();
				integrationToolBridge.replay();
			});
			ipc.start();
			dispatch({ kind: "runtime_started" });
		},
		async stop(reason: string) {
			if (state.phase.kind === "exited") return closed;
			recovery.drain();
			questionBridge.cancelAll(`Question request cancelled: ${reason}`);
			integrationToolBridge.cancelAll(`Integration tool request cancelled: ${reason}`);
			dispatch({ kind: "stop_requested", reason, exitAfterCleanup: false });
			await closed;
		},
	};
}

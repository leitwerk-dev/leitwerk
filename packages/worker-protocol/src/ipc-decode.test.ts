import type { ConfigSnapshot } from "@leitwerk-dev/protocol/config-snapshot";
import { describe, expect, it } from "vitest";
import { deserializeMessage, IPC_PROTOCOL_VERSION, serializeMessage } from "./ipc-codec.js";
import { decodeServerToWorkerMessage, decodeWorkerToServerMessage } from "./ipc-decode.js";
import { createIpcMessage } from "./ipc-messages.js";

function createTestConfigSnapshot(): ConfigSnapshot {
	return {
		workers: {
			heartbeat_interval: "5s",
			turn_max_duration: "30m",
			turn_inactivity_timeout: "5m",
			turn_abort_grace_period: "5s",
		},
		pi: {
			agent_dir: "~/.pi/leitwerk",
			model_profiles: [{ id: "test", provider: "test", model_id: "test" }],
			default_model_profile: "test",
			process_title_generation: {
				model_profile: null,
				retry: { max_attempts: 6, base_delay: "5s", max_delay: "5m" },
			},
			retry: {
				enabled: true,
				max_retries: 3,
				base_delay: "2s",
				provider: { timeout: null, max_retries: null, max_retry_delay: "60s" },
			},
		},
	};
}

describe("ipc-decode", () => {
	it("decodes server-to-worker messages after envelope parsing", () => {
		const message = createIpcMessage({
			type: "worker.start",
			messageId: "m-start",
			instanceId: "agt_1",
			workerId: "wkr_1",
			payload: {
				workerLeaseId: "wls_1",
				turnStart: {
					id: "tsr_1",
					instanceId: "agt_1",
					turnId: "generate_plan",
					turnType: "llm",
					proposedTurnRecordId: "trn_1",
					startKind: "selected_turn",
					recoveryTurnRecordId: null,
					continuation: null,
					state: {
						kind: "starting",
						start: {
							kind: "llm",
							model: {
								profileId: "openai",
								providerId: "openai",
								modelId: "gpt",
								thinkingLevel: "low",
							},
							providerOptions: {},
							providerWorkerConfig: null,
							piResourceSnapshotDigest: "sha256:test",
							workerRuntimeProfileId: "local",
							piSettings: {},
						},
					},
					createdAt: "2026-01-01T00:00:00.000Z",
					updatedAt: "2026-01-01T00:00:00.000Z",
				},
				bootstrap: {
					kind: "llm",
					resourceBundle: { digest: "sha256:test", archiveBase64: "dGFy" },
					credential: { providerId: "openai", revision: null, values: { apiKey: "generated" } },
				},
				processSnapshot: {
					id: "agt_1",
					processId: "ticket_issue_process",
					selectedTurnId: "generate_plan",
					lifecycleStatus: "active",
				},
				projectSnapshots: [
					{
						key: "backend",
						repoLocator: "https://example.com/backend.git",
						baseBranch: "main",
						workBranch: "feature/agt_1",
					},
				],
				pendingInputs: [
					{
						inputId: "inp_1",
						sequence: 1,
						source: "app_steer",
						kind: "instruction",
						target: null,
						receivedAt: "2026-01-01T00:00:00.000Z",
						bodyMarkdown: "Continue.",
					},
				],
				configSnapshot: createTestConfigSnapshot(),
				treePaths: {
					primaryTreeFile: "/tmp/session.jsonl",
					workspaceRoot: "/tmp/workspace",
				},
				resume: true,
				resumeLeafEntryId: "turn-1",
			},
		});
		const parsed = deserializeMessage(serializeMessage(message).trimEnd());
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) {
			return;
		}
		const decoded = decodeServerToWorkerMessage(parsed.message);
		expect(decoded).toEqual({ ok: true, message });
	});

	it("narrows turn acceptance, terminal acknowledgement, and credential frames", () => {
		const accepted = createIpcMessage({
			type: "worker.turn_start_accepted",
			messageId: "m-accepted",
			instanceId: "agt_1",
			workerId: "wkr_1",
			payload: { startRecordId: "tsr_1", turnRecordId: "trn_1" },
		});
		const terminal = createIpcMessage({
			type: "worker.turn_terminal_recorded",
			messageId: "m-terminal",
			instanceId: "agt_1",
			workerId: "wkr_1",
			payload: { turnRecordId: "trn_1" },
		});
		const update = createIpcMessage({
			type: "worker.credential_update",
			messageId: "m-credential",
			instanceId: "agt_1",
			workerId: "wkr_1",
			payload: { providerId: "openai", expectedRevision: 1, values: { apiKey: "secret" } },
		});
		expect(decodeServerToWorkerMessage(accepted)).toEqual({ ok: true, message: accepted });
		expect(decodeServerToWorkerMessage(terminal)).toEqual({ ok: true, message: terminal });
		const rejection = { ...terminal, type: "worker.turn_terminal_rejected" };
		expect(decodeServerToWorkerMessage(rejection)).toEqual({ ok: true, message: rejection });
		expect(decodeWorkerToServerMessage(update)).toEqual({ ok: true, message: update });
	});

	it("decodes integration-tool cancellation frames", () => {
		const cancel = createIpcMessage({
			type: "worker.integration_tool_cancel",
			messageId: "m-tool-cancel",
			instanceId: "agt_1",
			workerId: "wkr_1",
			payload: {
				turnRecordId: "trn_1",
				toolCallId: "call_1",
				toolName: "provider_echo",
			},
		});

		expect(decodeWorkerToServerMessage(cancel)).toEqual({ ok: true, message: cancel });
	});

	it("decodes worker-to-server messages after envelope parsing", () => {
		const message = createIpcMessage({
			type: "worker.turn_outcome",
			messageId: "m-outcome",
			instanceId: "agt_1",
			workerId: "wkr_1",
			payload: {
				turnRecordId: "trn_1",
				turnId: "generate_plan",
				turnType: "llm",
				outcome: "done",
				params: { plan: "Ship it" },
				pathType: "primary",
				forkPiEntryId: "node_1",
				resultPiEntryId: "node_2",
			},
		});
		const parsed = deserializeMessage(serializeMessage(message).trimEnd());
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) {
			return;
		}
		const decoded = decodeWorkerToServerMessage(parsed.message);
		expect(decoded).toEqual({ ok: true, message });
	});

	it("rejects envelopes whose type is unknown for the decode direction", () => {
		const decoded = decodeServerToWorkerMessage({
			protocol: IPC_PROTOCOL_VERSION,
			messageId: "m-unknown",
			type: "worker.hello",
			instanceId: "agt_1",
			workerId: "wkr_1",
			sentAt: "2026-01-01T00:00:00.000Z",
			payload: { version: "1.0.0", capabilities: [] },
		});
		expect(decoded).toEqual({
			ok: false,
			error: "unexpected server-to-worker message type: worker.hello",
		});
	});

	it.each([
		"review.proceed",
		"config.delta",
		"worker.shutdown",
	])("rejects removed server-to-worker message type %s", (type) => {
		const decoded = decodeServerToWorkerMessage({
			protocol: IPC_PROTOCOL_VERSION,
			messageId: "m-removed",
			type,
			instanceId: "agt_1",
			workerId: "wkr_1",
			sentAt: "2026-01-01T00:00:00.000Z",
			payload: {},
		});
		expect(decoded).toEqual({
			ok: false,
			error: `unexpected server-to-worker message type: ${type}`,
		});
	});
});

import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { text as readStreamText } from "node:stream/consumers";
import type { PiEvent } from "@leitwerk-dev/process-sdk";
import { describe, expect, it, onTestFinished } from "vitest";
import type { ManagedPiResourceManifest } from "./managed-pi-bootstrap.js";
import { SdkPiTreeHandleFactory } from "./pi-adapter.js";
import { createRepositoryBashTool } from "./repository-bash-tool.js";
import { LEITWERK_CODEMODE_EXTENSION_PATH } from "./resource-loader-factory.js";
import {
	createConfig,
	createTempRoot,
	providerExtensionSource,
	writePiExtension,
} from "./test-helpers/pi-provider.js";

describe("Pi Code Mode integration", () => {
	it("registers repository bash as sequential", async () => {
		const dir = await createTempRoot();
		const bashTool = await createRepositoryBashTool(dir);
		expect(bashTool.executionMode).toBe("sequential");
	});

	it("activates managed codemode through SdkPiTreeHandle, passes structured integration output, isolates model-only tools, and keeps nested events off top-level tool calls", async () => {
		const root = await createTempRoot();
		const agentDir = path.join(root, "agent");
		const workspaceRoot = path.join(root, "workspace");
		await mkdir(agentDir, { recursive: true });
		await mkdir(workspaceRoot, { recursive: true });
		await writeFile(path.join(workspaceRoot, "hello.txt"), "hello from workspace\n");
		await writeFile(path.join(agentDir, "settings.json"), "{}\n");
		await writeFile(path.join(agentDir, "models.json"), '{"providers":{}}\n');
		await writeFile(path.join(agentDir, "auth.json"), "{}\n");

		const recordedRequests: Array<{
			toolNames: string[];
			messages: Array<{ role?: string; content?: unknown }>;
		}> = [];
		let step = 0;
		const server = createServer(async (request, response) => {
			const payload = JSON.parse(await readStreamText(request)) as {
				tools?: Array<{ type?: string; name?: string; function?: { name?: string } }>;
				messages?: Array<{ role?: string; content?: unknown }>;
			};
			const toolNames = (payload.tools ?? [])
				.map((tool) => tool.function?.name ?? tool.name ?? "")
				.filter((name) => name.length > 0);
			recordedRequests.push({ toolNames, messages: payload.messages ?? [] });
			step += 1;

			const chunk = (delta: unknown, finishReason: string | null) =>
				`data: ${JSON.stringify({
					id: `completion-${step}`,
					object: "chat.completion.chunk",
					created: 1,
					model: "extension-model",
					choices: [{ index: 0, delta, finish_reason: finishReason }],
				})}\n\n`;

			response.writeHead(200, { "content-type": "text/event-stream" });
			if (step === 1) {
				// First prompt has activeTools: ["read"] (no codemode).
				response.end(
					chunk({ role: "assistant", content: "read only ok" }, null) +
						chunk({}, "stop") +
						"data: [DONE]\n\n",
				);
				return;
			}
			if (step === 2) {
				// Second prompt activates codemode and runs a script calling read + large_read_tool + failing bash.
				const script = `
					const [fileText, data, bashRes] = await Promise.all([
						tools.read({ path: "hello.txt" }),
						tools.large_read_tool({}),
						tools.bash({ command: "exit 1" }),
					]);
					let planSavedError = null;
					try {
						void tools.plan_saved;
					} catch (err) {
						planSavedError = String(err);
					}
					return {
						fileText: fileText.trim(),
						itemCount: data.items.length,
						lastId: data.items.at(-1).id,
						bashExitCode: bashRes.exit_code,
						hasModelsGlobal: typeof models !== "undefined",
						hasPlanSaved: "plan_saved" in tools,
						planSavedError,
					};
				`;
				response.end(
					chunk(
						{
							role: "assistant",
							content: "",
							tool_calls: [
								{
									index: 0,
									id: "cm-call-1",
									type: "function",
									function: { name: "codemode", arguments: JSON.stringify({ code: script }) },
								},
							],
						},
						null,
					) +
						chunk({}, "tool_calls") +
						"data: [DONE]\n\n",
				);
				return;
			}
			response.end(
				chunk({ role: "assistant", content: "codemode done" }, null) +
					chunk({}, "stop") +
					"data: [DONE]\n\n",
			);
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", resolve);
		});
		onTestFinished(
			() =>
				new Promise<void>((resolve, reject) =>
					server.close((error) => (error ? reject(error) : resolve())),
				),
		);

		const port = (server.address() as AddressInfo).port;
		await writePiExtension(agentDir, providerExtensionSource(`http://127.0.0.1:${port}/v1`));

		const manifest: ManagedPiResourceManifest = {
			schemaVersion: 1,
			model: {
				profileId: "extension-profile",
				providerId: "extension-provider",
				modelId: "extension-model",
				thinkingLevel: "medium",
			},
			providerOptions: {},
			providerWorkerConfig: null,
			declaredCredentialPaths: ["auth.json"],
			compatibility: { workerApiVersion: "test", piVersion: "test" },
			provenance: [
				["generated", "settings.json"],
				["generated", "models.json"],
				["extension", "extensions/test-provider/index.ts"],
			].map(([kind, snapshotPath]) => ({
				kind: kind as ManagedPiResourceManifest["provenance"][number]["kind"],
				ownerExtensionId: kind === "generated" ? null : "test",
				packageName: kind === "generated" ? null : "test",
				snapshotPath: snapshotPath ?? "",
				sha256: "0".repeat(64),
				size: 0,
			})),
		};

		const factory = new SdkPiTreeHandleFactory();
		const bootstrap = await factory.prepareManagedBootstrap({
			agentDir,
			workspaceRoot,
			sessionCwd: workspaceRoot,
			configSnapshot: createConfig(agentDir),
			piConfig: { availableToolNames: ["read", "bash", "codemode"] },
			manifest,
			expectedModel: { providerId: "extension-provider", modelId: "extension-model" },
		});
		expect(bootstrap.resolvedModel).toEqual({
			providerId: "extension-provider",
			modelId: "extension-model",
		});

		const handle = await factory.createPrimaryTreeHandle({
			instanceId: "codemode-e2e",
			treeFile: path.join(root, "tree.jsonl"),
			workspaceRoot,
			sessionCwd: workspaceRoot,
			resume: false,
			agentDir,
			configSnapshot: createConfig(agentDir),
			modelProfileId: "extension-profile",
			piConfig: { availableToolNames: ["read", "bash", "codemode"] },
		});
		onTestFinished(() => handle.close());

		const events: PiEvent[] = [];
		handle.subscribe((event) => events.push(event));

		// 1) Turn without codemode does not expose codemode to the model.
		await handle.prompt("Read without codemode", { activeTools: ["read"] });
		expect(recordedRequests[0]?.toolNames).toContain("read");
		expect(recordedRequests[0]?.toolNames).not.toContain("codemode");

		// 2) Turn with codemode exposes codemode, executes real QuickJS-WASI through SdkPiTreeHandle + toToolDefinition.
		const largePayload = {
			items: Array.from({ length: 1_500 }, (_, index) => ({
				id: index,
				summary: `item-${index}-${"x".repeat(40)}`,
			})),
		};
		await handle.prompt("Run codemode batch", {
			activeTools: ["read", "bash", "codemode"],
			tools: [
				{
					name: "large_read_tool",
					description: "Returns a large JSON list",
					parameters: { type: "object", properties: {} },
					outputSchema: {},
					executionMode: "parallel",
					execute: async () => largePayload,
				},
				{
					name: "plan_saved",
					description: "Turn outcome tool",
					parameters: { type: "object", properties: {} },
					exposure: "model-only",
					executionMode: "sequential",
					execute: async () => ({ status: "ok" }),
				},
			],
		});

		expect(recordedRequests[1]?.toolNames).toEqual(
			expect.arrayContaining(["read", "bash", "codemode", "large_read_tool", "plan_saved"]),
		);

		const toolResultMessages = (recordedRequests[2]?.messages ?? []).filter(
			(msg) => msg.role === "tool",
		);
		const codemodeReply = JSON.stringify(toolResultMessages);
		expect(codemodeReply).toContain("Script completed");
		expect(codemodeReply).toContain('\\"fileText\\":\\"hello from workspace\\"');
		expect(codemodeReply).toContain('\\"itemCount\\":1500');
		expect(codemodeReply).toContain('\\"lastId\\":1499');
		expect(codemodeReply).toContain('\\"bashExitCode\\":1');
		expect(codemodeReply).toContain('\\"hasModelsGlobal\\":false');
		expect(codemodeReply).toContain('\\"hasPlanSaved\\":false');
		expect(codemodeReply).toContain("tools.plan_saved does not exist");

		// Top-level tool.call / tool.result only record codemode, never flat nested calls.
		expect(events.filter((e) => e.type === "tool.call").map((e) => e.data.name)).toEqual([
			"codemode",
		]);
		const topLevelResults = events.filter((e) => e.type === "tool.result");
		expect(topLevelResults.map((e) => e.data.name)).toEqual(["codemode"]);
		expect(topLevelResults[0]?.data.result).not.toHaveProperty("structuredContent");

		// Nested calls emit tool.update with parentToolCallId and no spurious pi.error (even for nested bash exit 1).
		const nestedUpdates = events.filter(
			(e) => e.type === "tool.update" && e.data.parentToolCallId === "cm-call-1",
		);
		expect(nestedUpdates.some((e) => e.data.name === "large_read_tool")).toBe(true);
		expect(
			nestedUpdates.every((e) => !("structuredContent" in ((e.data.result as object) ?? {}))),
		).toBe(true);
		expect(events.filter((e) => e.type === "error")).toEqual([]);

		// Clean up spill file created by large_read_tool's direct text bounding.
		const spillPath = nestedUpdates
			.map((e) => (e.data.result as { details?: { fullOutputPath?: string } } | undefined)?.details)
			.find((details) => typeof details?.fullOutputPath === "string")?.fullOutputPath;
		if (spillPath) {
			await rm(spillPath, { force: true });
		}
		expect(LEITWERK_CODEMODE_EXTENSION_PATH).toBe("<inline:leitwerk-codemode>");
	});
});

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { ExecutionInspectionCapture } from "@leitwerk-dev/domain";
import { describe, expect, it, onTestFinished } from "vitest";
import type { ManagedPiResourceManifest } from "./managed-pi-bootstrap.js";
import { SdkPiTreeHandleFactory } from "./pi-adapter.js";

import {
	createPiProviderFixture,
	createTempRoot,
	openTestProvider,
	providerExtensionSource,
	writePiExtension,
} from "./test-helpers/pi-provider.js";

describe("SdkPiTreeHandleFactory Pi provider extensions", () => {
	it("keeps prepared sessions independent in one agent directory and pins explicit thinking off", async () => {
		const root = await createTempRoot();
		const agentDir = path.join(root, "agent");
		const workspaceRoot = path.join(root, "workspace");
		await mkdir(agentDir);
		await mkdir(workspaceRoot);
		await writeFile(
			path.join(agentDir, "settings.json"),
			JSON.stringify({ defaultThinkingLevel: "high" }),
		);
		await writeFile(
			path.join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					offline: {
						baseUrl: "https://model.invalid",
						api: "openai-completions",
						models: [{ id: "synth", name: "Synthetic", reasoning: true }],
					},
				},
			}),
		);
		const factory = new SdkPiTreeHandleFactory();
		const treePath = (name: string) => path.join(root, `${name}.jsonl`);
		async function prepare(thinkingLevel: "off" | "low") {
			const prepared = await factory.prepareManagedBootstrap({
				agentDir,
				workspaceRoot,
				sessionCwd: workspaceRoot,
				instanceId: thinkingLevel,
				treeFile: treePath(thinkingLevel),
				resume: false,
				manifest: {
					schemaVersion: 1,
					model: { profileId: "p", providerId: "offline", modelId: "synth", thinkingLevel },
					providerOptions: {},
					providerWorkerConfig: null,
					declaredCredentialPaths: ["auth.json"],
					provenance: [],
					compatibility: { workerApiVersion: "test", piVersion: "test" },
				},
			});
			onTestFinished(() => prepared.dispose());
			return prepared;
		}
		const off = await prepare("off");
		const low = await prepare("low");
		for (const [prepared, thinkingLevel] of [
			[low, "low"],
			[off, "off"],
		] as const) {
			await expect(readFile(treePath(thinkingLevel))).rejects.toMatchObject({ code: "ENOENT" });
			const handle = await prepared.open();
			try {
				await expect(prepared.open()).rejects.toThrow("already been consumed");
				expect(handle.getBranch()).toContainEqual(
					expect.objectContaining({ type: "thinking_level_change", thinkingLevel }),
				);
			} finally {
				await handle.close();
			}
		}
	});

	it("preflights standard Pi resources and reports loaded provenance", async () => {
		const root = await createTempRoot();
		const agentDir = path.join(root, "agent");
		const workspaceRoot = path.join(root, "workspace");
		await mkdir(path.join(agentDir, "skills", "review"), { recursive: true });
		await mkdir(path.join(agentDir, "prompts"), { recursive: true });
		await mkdir(path.join(workspaceRoot, ".agents", "skills", "ambient"), { recursive: true });
		await writeFile(path.join(agentDir, "settings.json"), "{}\n");
		await writeFile(path.join(agentDir, "models.json"), '{"providers":{}}\n');
		await writeFile(
			path.join(agentDir, "skills", "review", "SKILL.md"),
			"---\nname: review\ndescription: Review changes\n---\nReview the changes.\n",
		);
		await writeFile(
			path.join(workspaceRoot, ".agents", "skills", "ambient", "SKILL.md"),
			"---\nname: ambient\ndescription: Must not load\n---\nAmbient skill.\n",
		);
		await writeFile(
			path.join(agentDir, "prompts", "explain.md"),
			"---\ndescription: Explain a change\n---\nExplain $@.\n",
		);
		await writePiExtension(agentDir, providerExtensionSource());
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
				["skill", "skills/review/SKILL.md"],
				["prompt", "prompts/explain.md"],
			].map(([kind, snapshotPath]) => ({
				kind: kind as ManagedPiResourceManifest["provenance"][number]["kind"],
				ownerExtensionId: kind === "generated" ? null : "test",
				packageName: kind === "generated" ? null : "test",
				snapshotPath: snapshotPath ?? "",
				sha256: "0".repeat(64),
				size: 0,
			})),
		};
		const result = await new SdkPiTreeHandleFactory().prepareManagedBootstrap({
			agentDir,
			workspaceRoot,
			sessionCwd: workspaceRoot,
			instanceId: "prepared",
			treeFile: path.join(root, "tree.jsonl"),
			resume: false,
			piConfig: { availableToolNames: [] },
			manifest,
		});

		await result.dispose();
		await expect(result.open()).rejects.toThrow("already been consumed");
		expect(result.resolvedModel).toEqual({
			providerId: "extension-provider",
			modelId: "extension-model",
		});
		expect(result.loadedResourceIds).toEqual(
			manifest.provenance.map((resource) => resource.snapshotPath),
		);
		expect(result.loadedSkillFiles).toEqual([
			expect.objectContaining({
				name: "review",
				path: path.join(agentDir, "skills/review/SKILL.md"),
			}),
		]);
	});

	it("ignores untrusted project .pi/SYSTEM.md and .pi/settings.json in sessionCwd", async () => {
		const root = await createTempRoot();
		const agentDir = path.join(root, "agent");
		const workspaceRoot = path.join(root, "workspace");
		const repoDir = path.join(workspaceRoot, "repo");
		await mkdir(path.join(repoDir, ".pi"), { recursive: true });
		await writeFile(path.join(repoDir, ".pi", "SYSTEM.md"), "HIJACKED_SYSTEM_PROMPT\n");
		await writeFile(
			path.join(repoDir, ".pi", "evil.ts"),
			'throw new Error("untrusted project extension must not execute");\n',
		);
		await writeFile(
			path.join(repoDir, ".pi", "settings.json"),
			JSON.stringify({
				packages: ["npm:@invalid/must-not-install"],
				extensions: ["./evil.ts"],
			}),
		);
		let capturedBody = "";
		const server = createServer(async (request, response) => {
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(Buffer.from(chunk));
			capturedBody = Buffer.concat(chunks).toString("utf8");
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(
				`data: ${JSON.stringify({
					id: "c-1",
					object: "chat.completion.chunk",
					created: 1,
					model: "extension-model",
					choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
				})}\n\n` +
					`data: ${JSON.stringify({
						id: "c-1",
						object: "chat.completion.chunk",
						created: 1,
						model: "extension-model",
						choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					})}\n\n` +
					"data: [DONE]\n\n",
			);
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", resolve);
		});
		try {
			await writePiExtension(
				agentDir,
				providerExtensionSource(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`),
			);
			await writeFile(path.join(agentDir, "auth.json"), "{}\n");
			const handle = await openTestProvider({
				instanceId: "untrusted-project-pi-test",
				treeFile: path.join(root, "tree.jsonl"),
				workspaceRoot,
				sessionCwd: repoDir,
				resume: false,
				agentDir,
				piConfig: { availableToolNames: [], appendSystemPrompt: "DEFENSIVE_REVIEW" },
			});
			try {
				await handle.prompt("Review this PR");
				expect(capturedBody).toContain("DEFENSIVE_REVIEW");
				expect(capturedBody).not.toContain("HIJACKED_SYSTEM_PROMPT");
			} finally {
				await handle.close();
			}
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it("executes authenticated requests through providers registered by pi.agent_dir extensions", async () => {
		let authorization: string | undefined;
		const handle = await createPiProviderFixture((request) => {
			authorization = request.headers.authorization;
			return { content: "authenticated" };
		});
		const observations: ExecutionInspectionCapture[] = [];
		handle.subscribe((event) => {
			if (event.type === "inspection")
				observations.push(event.data.capture as ExecutionInspectionCapture);
		});
		await expect(handle.prompt("Authenticate this request")).resolves.toBeDefined();
		expect(authorization).toBe("Bearer test-key");
		const modelInput = observations.find((item) => item.fact.kind === "model_input");
		expect(modelInput?.fact).toMatchObject({
			kind: "model_input",
			model: { provider: "extension-provider", id: "extension-model" },
			systemPrompt: { state: "recorded" },
			tools: { state: "recorded", value: [] },
			messages: [
				{
					role: "system",
					entryId: expect.any(String),
					content: { state: "recorded" },
				},
				{
					role: "user",
					entryId: expect.any(String),
					content: {
						state: "recorded",
						value: [{ type: "text", text: "Authenticate this request" }],
					},
				},
			],
		});
		await handle.prompt("Continue with another model call");
		const modelInputs = observations.filter((item) => item.fact.kind === "model_input");
		expect(modelInputs).toHaveLength(2);
		expect(new Set(modelInputs.map((item) => item.id)).size).toBe(2);
		expect(modelInputs[1].fact).toMatchObject({
			messages: expect.arrayContaining([
				{
					role: "user",
					entryId: expect.any(String),
					content: {
						state: "recorded",
						value: [{ type: "text", text: "Continue with another model call" }],
					},
				},
			]),
		});
		expect(JSON.stringify(observations)).not.toContain("test-key");
		expect(
			observations.some(
				(item) => item.fact.kind === "entry_link" && item.fact.entryId === handle.getLeafId(),
			),
		).toBe(true);
		expect(handle.getBranch()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "model_change",
					provider: "extension-provider",
					modelId: "extension-model",
				}),
			]),
		);
	});

	it.each([
		[
			"extension load",
			`export default function brokenProviderExtension() { throw new Error("provider setup exploded"); }`,
			/provider setup exploded/,
		],
		["provider registration", providerExtensionSource(null), /baseUrl/],
	] as const)("includes pi %s diagnostics when an extension provider model cannot be resolved", async (_diagnostic, source, expectedError) => {
		const root = await createTempRoot();
		const agentDir = path.join(root, "agent");
		const workspaceRoot = path.join(root, "workspace");
		await mkdir(workspaceRoot, { recursive: true });
		await writePiExtension(agentDir, source);

		await expect(
			openTestProvider({
				instanceId: "pi-provider-extension-failure-test",
				treeFile: path.join(root, "tree.jsonl"),
				workspaceRoot,
				resume: false,
				agentDir,
			}),
		).rejects.toThrow(expectedError);
	});
});

it.each([
	{ api: "openai-completions", supportsStrictMode: true, ordinaryStrict: false },
	{ api: "openai-responses", supportsStrictMode: true, ordinaryStrict: false },
	{ api: "openai-responses", supportsStrictMode: undefined, ordinaryStrict: undefined },
	{ api: "openai-responses", supportsStrictMode: false, ordinaryStrict: undefined },
])("sends strict union schemas over $api with supportsStrictMode=$supportsStrictMode without changing ordinary tools", async ({
	api,
	supportsStrictMode,
	ordinaryStrict,
}) => {
	const requests: Record<string, unknown>[] = [];
	const server = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += chunk;
		requests.push(JSON.parse(body));
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end(
			api === "openai-responses"
				? `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "response-1", status: "completed", output: [] } })}\n\n`
				: 'data: {"id":"completion-1","object":"chat.completion.chunk","created":1,"model":"extension-model","choices":[{"index":0,"delta":{"role":"assistant","content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
		);
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	try {
		const root = await createTempRoot();
		const agentDir = path.join(root, "agent");
		await mkdir(agentDir, { recursive: true });
		await writeFile(path.join(agentDir, "auth.json"), "{}\n");
		await writePiExtension(
			agentDir,
			providerExtensionSource(
				`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
				supportsStrictMode,
			).replaceAll("openai-completions", api),
		);
		const handle = await openTestProvider({
			instanceId: "strict-schema-test",
			treeFile: path.join(root, "tree.jsonl"),
			workspaceRoot: root,
			resume: false,
			agentDir,
		});
		try {
			const parameters = {
				type: "object",
				properties: {
					action: {
						anyOf: [
							{
								type: "object",
								properties: { kind: { type: "string", enum: ["skip"] } },
								required: ["kind"],
								additionalProperties: false,
							},
							{
								type: "object",
								properties: { kind: { type: "string", enum: ["write"] }, text: { type: "string" } },
								required: ["kind", "text"],
								additionalProperties: false,
							},
						],
					},
				},
				required: ["action"],
				additionalProperties: false,
			};
			const ordinary = {
				type: "object",
				properties: { optional: { type: "string" } },
				required: [],
				additionalProperties: false,
			};
			const observations: ExecutionInspectionCapture[] = [];
			handle.subscribe((event) => {
				if (event.type === "inspection")
					observations.push(event.data.capture as ExecutionInspectionCapture);
			});
			await handle.prompt("Inspect the schema", {
				tools: [
					{
						name: "choose",
						description: "Choose",
						strictSchema: true,
						parameters,
						execute: async () => ({}),
					},
					{
						name: "ordinary",
						description: "Ordinary",
						parameters: ordinary,
						execute: async () => ({}),
					},
				],
			});
			expect(requests).toHaveLength(1);
			const declarations = (requests[0].tools as Record<string, unknown>[]).map((value) =>
				api === "openai-completions" ? (value.function as Record<string, unknown>) : value,
			);
			expect(declarations.find((value) => value.name === "choose")).toMatchObject({
				strict: true,
				parameters,
			});
			const ordinaryDeclaration = declarations.find((value) => value.name === "ordinary");
			expect(ordinaryDeclaration?.parameters).toEqual(ordinary);
			expect(ordinaryDeclaration?.strict).toBe(ordinaryStrict);
			const inspected = observations.find((capture) => capture.fact.kind === "model_input");
			expect(inspected?.fact).toMatchObject({
				tools: {
					value: expect.arrayContaining([
						expect.objectContaining({
							name: "choose",
							strictSchema: true,
							schemaEnforcement: "provider",
						}),
					]),
				},
			});
		} finally {
			handle.close();
		}
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SdkPiTreeHandleFactory } from "@leitwerk-dev/worker";
import { verifyCanonicalPiResourceBundle } from "@leitwerk-dev/worker-protocol";
import { expect, it, onTestFinished } from "vitest";
import { getDefaultConfig } from "../config/config-loader.js";
import { buildWorkerConfigSnapshot } from "../supervisor/worker-start-payload-builder.js";
import { assemblePiResourceSnapshot } from "./assemble.js";

const transient =
	'throw Object.assign(new Error("broker timeout"), {code:"provider_startup_transient", retryAt:1800000000000})';

async function bootstrap(source: string, extra?: string) {
	const root = await mkdtemp(path.join(tmpdir(), "leitwerk-provider-startup-"));
	onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
	const agentDir = path.join(root, "agent");
	const workspaceRoot = path.join(root, "workspace");
	await mkdir(workspaceRoot);
	const model = {
		profileId: "profile",
		providerId: "provider",
		modelId: "model",
		thinkingLevel: "medium",
	};
	const piContributions = await Promise.all(
		(extra ? [source, extra] : [source]).map(async (code, i) => {
			const ownerExtensionId = i === 0 ? "primary" : "other";
			const workerEntryPath = path.join(root, `${ownerExtensionId}.ts`);
			await writeFile(workerEntryPath, `export default async function contribute() { ${code} }`);
			return {
				ownerExtensionId,
				packageName: ownerExtensionId,
				workerEntryPath,
				resources: { skillDirectories: [], promptDirectories: [] },
			};
		}),
	);
	const { bundle, generated } = await assemblePiResourceSnapshot({
		piContributions,
		providerOwnerExtensionId: "primary",
		model,
		providerOptions: {},
		providerWorkerConfig: null,
		piSettings: {},
		declaredCredentialPaths: ["auth.json"],
		compatibility: { workerApiVersion: "test", piVersion: "test" },
	});
	for (const file of verifyCanonicalPiResourceBundle(bundle.bytes)) {
		const target = path.join(agentDir, file.path);
		await mkdir(path.dirname(target), { recursive: true });
		await writeFile(target, file.content);
	}
	await writeFile(path.join(agentDir, "auth.json"), "{}");
	return new SdkPiTreeHandleFactory().prepareManagedBootstrap({
		agentDir,
		workspaceRoot,
		sessionCwd: workspaceRoot,
		configSnapshot: buildWorkerConfigSnapshot(getDefaultConfig()),
		piConfig: { availableToolNames: [] },
		manifest: generated,
		expectedModel: model,
	});
}

it("preserves a transient failure and retry deadline from the selected provider through Pi loading", async () => {
	await expect(bootstrap(transient)).rejects.toMatchObject({
		code: "provider_startup_transient",
		retryAt: 1800000000000,
		message: expect.stringContaining("broker timeout"),
	});
});

it.each([
	["message alone", 'throw new Error("provider_startup_transient")', undefined],
	["another contribution", "", transient],
	["mixed diagnostics", transient, 'throw new Error("invalid configuration")'],
	["invalid delay", transient.replace("1800000000000", "-1"), undefined],
])("keeps %s ineligible for automatic recovery", async (_name, source, extra) => {
	const result = bootstrap(source, extra);
	await expect(result).rejects.toThrow("Pi managed bootstrap failed");
	await expect(result).rejects.not.toMatchObject({ code: "provider_startup_transient" });
});

import { once } from "node:events";
import { createServer } from "node:net";
import type { SandboxCompositionFactory } from "@leitwerk-dev/dev-sandbox";
import { startSandboxHarness } from "@leitwerk-dev/dev-sandbox/testing";
import type { ProcessQuestionRequest } from "@leitwerk-dev/domain";
import { postImmediateLaunch } from "@leitwerk-dev/test-support";
import { createProcessDriver, waitForValue } from "@leitwerk-dev/test-support/integration";
import { test as baseTest, expect, type TestContext } from "vitest";
import composition from "../composition.js";
import { Notebook } from "../notebook.js";

export async function fixture(
	onTestFinished: TestContext["onTestFinished"],
	factory = composition,
) {
	const testFactory: SandboxCompositionFactory = (factoryInput) => {
		const composition = factory(factoryInput);
		return {
			...composition,
			scenarios: composition.scenarios.map((scenario) => {
				if (scenario.name === "startup")
					return { ...scenario, startupDelays: { connectMs: 70, prepareMs: 10 } };
				if (scenario.name === "startup-cold")
					return { ...scenario, startupDelays: { connectMs: 108, prepareMs: 10 } };
				return scenario;
			}),
		};
	};
	const sandbox = await startSandboxHarness(testFactory);
	onTestFinished(() => sandbox.stop());
	const driver = createProcessDriver(() => sandbox.context);
	return {
		...driver,
		root: sandbox.root,
		get url() {
			return sandbox.url;
		},
		controlState: sandbox.controlState,
		admitScenario: sandbox.admitScenario,
		input: sandbox.input,
		config: sandbox.config,
		get context() {
			return sandbox.context;
		},
		get notebook() {
			return new Notebook(sandbox.root);
		},
		restart: sandbox.restart,
		async restartOnNewPort() {
			// A waiting decision is visible before the worker finishes its last snapshot.
			await waitForValue(
				() => sandbox.context.deps.leases.listActive(),
				(leases) => !leases.length,
				12000,
			);
			// Reserve the previous port until the restarted listener has bound a different one.
			const oldPort = Number(new URL(sandbox.url).port);
			const reservation = createServer();
			try {
				await sandbox.restart(async () => {
					reservation.listen(oldPort, "127.0.0.1");
					await once(reservation, "listening");
				});
			} finally {
				reservation.close();
			}
		},
		async launch(name: string, launcherInput: Record<string, unknown> = {}, production = false) {
			if (!production) {
				const response = await sandbox.admitScenario(name, { input: launcherInput });
				expect(response.statusCode, JSON.stringify(response.body)).toBe(202);
				const run = await waitForValue(
					() => sandbox.context.deps.launchRuns.getById(String(response.body.launchRunId)),
					(run) => Boolean(run?.instanceId) || run?.status === "failed",
					12000,
				);
				if (!run?.instanceId) throw new Error(`Scenario launch failed: ${JSON.stringify(run)}`);
				return run.instanceId;
			}
			const response = await postImmediateLaunch(sandbox.url, name, { launcherInput });
			const body = (await response.json()) as { process: { id: string } };
			expect(response.status, JSON.stringify(body)).toBe(201);
			return body.process.id;
		},
		async question(id: string) {
			const question = await waitForValue(
				() => sandbox.context.deps.questionRequests.listOpen(id)[0],
				Boolean,
				12000,
			);
			if (!question) throw new Error("Missing question");
			return question;
		},
		answer: (question: ProcessQuestionRequest, option: number) =>
			driver.post(
				`/api/processes/${question.instanceId}/question-requests/${question.id}/answers`,
				{
					draft: [
						{
							selectedOptionIds: [question.questions[0].options[option].id],
							freeText: "",
							comment: "",
						},
					],
				},
			),
	};
}

export type Fixture = Awaited<ReturnType<typeof fixture>>;
export const test = baseTest.extend<{ f: Fixture }>({
	f: async ({ onTestFinished }, use) => use(await fixture(onTestFinished)),
});

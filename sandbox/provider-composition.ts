import type { SandboxCompositionFactory } from "@leitwerk-dev/dev-sandbox";
import forgejoExtension, { setupForgejoIntegration } from "@leitwerk-dev/forgejo";
import type { LocalForgejoAdapter } from "@leitwerk-dev/forgejo/testing";
import { createForgejoRepoChange } from "@leitwerk-dev/forgejo-repo-change";
import githubExtension, { setupGitHubIntegration } from "@leitwerk-dev/github";
import { createPollingTestExtension } from "@leitwerk-dev/test-support";
import {
	type LocalRepositorySeed,
	readLocalJson,
	writeLocalJson,
} from "@leitwerk-dev/test-support/local-git";
import { StubPiTreeHandleFactory } from "@leitwerk-dev/test-support/worker-testing";
import woodpeckerExtension, { setupWoodpeckerIntegration } from "@leitwerk-dev/woodpecker";
import { LocalWoodpeckerAdapter } from "@leitwerk-dev/woodpecker/testing";
import { createNotebookComposition } from "./composition.js";
import { forgejoScenarios, forgejoScripts } from "./forgejo-workflows.js";
import { localForges } from "./local-forges.js";
import { localGitExtension, localGitSsh, localIntegration } from "./local-integrations.js";
import { providerControls } from "./provider-controls.js";
import { notebookScriptResolver } from "./scenarios.js";

const defaultSeeds: LocalRepositorySeed[] = [
	{
		owner: "examples",
		name: "garden",
		files: {
			"README.md": "# Garden notebook\n",
			"notes.txt": "Record planting dates.\n",
			"check.txt": "fail\n",
			"check.mjs":
				"import { readFileSync } from 'node:fs';\nif (readFileSync(new URL('./check.txt', import.meta.url), 'utf8').trim() !== 'pass') throw new Error('check.txt must contain pass');\n",
		},
	},
];

function forgejoGitSsh(forgejo: LocalForgejoAdapter) {
	return localGitSsh("local", forgejo.git, (locator, branch) =>
		forgejo.state.repositories.some(
			({ repository }) => repository.ssh_url === locator && repository.default_branch === branch,
		),
	);
}

/** Public-only composition for real local PR delivery, providers and tickets. */
export function createProviderComposition(
	seeds = defaultSeeds,
	gitSsh = forgejoGitSsh,
): SandboxCompositionFactory {
	if (!seeds.length) throw new Error("At least one workflow seed is required");
	return (input) => {
		const clock = readLocalJson(input.paths.directory, "providers-clock.json", {
			version: 1,
			now: Date.now(),
		});
		const pollingOptions = { now: () => clock.now };
		const { forgejo, github, seedGitHub, registerReceipts } = localForges(input, pollingOptions);
		const woodpecker = new LocalWoodpeckerAdapter({
			root: input.paths.directory,
			...pollingOptions,
			baseUrl: "https://woodpecker.sandbox.test",
		});
		const workflow = createForgejoRepoChange({ docker: false });
		const scenarios = forgejoScenarios(
			input.paths.directory,
			`${seeds[0].owner}/${seeds[0].name}`,
			workflow.launcher.launcher.id,
			input.mode === "scripted",
		);
		workflow.process.repositoryCredentials = () => [];
		const controls = providerControls(forgejo, woodpecker, poll);
		const providers = [
			createPollingTestExtension(forgejoExtension.manifest, (api) =>
				setupForgejoIntegration(api, localIntegration(forgejo.client()), undefined, pollingOptions),
			),
			createPollingTestExtension(githubExtension.manifest, (api) =>
				setupGitHubIntegration(api, localIntegration(github.client()), pollingOptions),
			),
			createPollingTestExtension(woodpeckerExtension.manifest, (api) =>
				setupWoodpeckerIntegration(api, localIntegration(woodpecker.client()), pollingOptions),
			),
		];
		async function poll() {
			clock.now = Math.max(clock.now, Date.now()) + 60_000;
			writeLocalJson(input.paths.directory, "providers-clock.json", clock);
			const results = [];
			for (const provider of providers) results.push(await provider.poll());
			return results;
		}
		const notebook = createNotebookComposition(
			undefined,
			(notebook, context) =>
				new StubPiTreeHandleFactory({
					recordSessionTrace: true,
					toolCallScriptResolver: forgejoScripts(
						forgejo,
						context,
						notebookScriptResolver(notebook, context),
					),
				}),
			{ extensions: [localGitExtension(gitSsh(forgejo)), workflow.extension, ...providers] },
		)(input);
		return {
			...notebook,
			scenarios: [...notebook.scenarios, ...scenarios],
			processConfigs: {
				...notebook.processConfigs,
				forgejo_repo_change_process: {
					default_model_profile: input.modelProfileId,
					turn_configs: {},
					watchers: {
						use_leitwerk: {
							enabled: true,
							profile: "local",
							poll_interval: "30s",
							repositories: { include: seeds.map((s) => `${s.owner}/${s.name}`) },
							labels: { trigger: "use-leitwerk", done: "leitwerk-done" },
						},
					},
				},
			},
			async initialize() {
				await notebook.initialize?.();
				for (const seed of seeds) {
					forgejo.seed({ ...seed, labels: ["use-leitwerk", "leitwerk-done"] });
					woodpecker.seed(`${seed.owner}/${seed.name}`);
				}
				seedGitHub("workshop");
				woodpecker.seed("examples/workshop");
			},
			controlState: () => ({
				...notebook.controlState?.(),
				forgejoDelivery: true,
				providers: { forgejo: forgejo.state, github: github.state, woodpecker: woodpecker.state },
				providerTime: clock.now,
			}),
			poll,
			async registerControls(context) {
				await notebook.registerControls?.(context);
				controls.register(context);
				registerReceipts(context.app);
			},
		};
	};
}
export default createProviderComposition();

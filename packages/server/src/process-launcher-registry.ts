import { randomUUID } from "node:crypto";
import type { ExtensionCatalog } from "@leitwerk-dev/extension-runtime";
import type {
	CompiledProcess,
	LauncherContext,
	LauncherModelProfileSummary,
	LauncherReadiness,
	ProcessLaunchConfig,
	ProcessLauncherDefinition,
	ProcessLauncherService,
	ResolvedProcessLauncher,
	UiLauncherSummary,
} from "@leitwerk-dev/process-sdk";
import { SafeLaunchPreparationError } from "@leitwerk-dev/process-sdk";
import { normalizeFormNumbers } from "@leitwerk-dev/protocol/form-contract";
import type { CommitMessageConfig } from "./config/config-types.js";
import { buildProcessLaunchPlan, validateLaunchPreparationChecks } from "./process-launch-plan.js";

interface RegisteredProcessLauncher {
	processDef: CompiledProcess;
	definition: ProcessLauncherDefinition;
	summary: UiLauncherSummary;
}

interface ProcessLauncherRegistryOptions {
	modelProfiles?: readonly LauncherModelProfileSummary[];
	getModelProfilesForProcess?: (processId: string) => readonly LauncherModelProfileSummary[];
	commitMessages?: CommitMessageConfig;
	logger?: { warn(message: string): void };
}

function buildResolvedProcessLauncher(
	launcher: RegisteredProcessLauncher,
	launchConfig: ProcessLaunchConfig,
	commitMessages?: CommitMessageConfig,
): ResolvedProcessLauncher {
	return {
		launcherId: launcher.definition.id,
		processId: launcher.processDef.id,
		displayName: launcher.processDef.displayName,
		launchConfig,
		launchPlan: buildProcessLaunchPlan({
			processDef: launcher.processDef,
			launchConfig,
			launcherId: launcher.definition.id,
			metadataAdditions: { launcherId: launcher.definition.id },
			errorSubject: `Launcher '${launcher.definition.id}'`,
			commitMessages,
		}),
	};
}

export function buildProcessLauncherRegistry(
	catalog: Pick<ExtensionCatalog, "processes">,
	options: ProcessLauncherRegistryOptions = {},
): ProcessLauncherService {
	const launchers = new Map<string, RegisteredProcessLauncher>();

	for (const processDef of catalog.processes.values()) {
		for (const [launcherId, definition] of processDef.launchers) {
			if (launchers.has(launcherId)) {
				throw new Error(`Launcher '${launcherId}' is already registered`);
			}
			launchers.set(launcherId, {
				processDef,
				definition,
				summary: {
					id: definition.id,
					processId: processDef.id,
					displayName: processDef.displayName,
					label: definition.label,
					description: definition.description,
					card: definition.ui.card,
					launchConfigSchema: definition.ui.launchConfigSchema,
				},
			});
		}
	}

	function requireUiLauncher(launcherId: string) {
		const launcher = launchers.get(launcherId);
		if (!launcher) throw new Error(`Unknown launcher '${launcherId}'`);
		return { launcher, ui: launcher.definition.ui };
	}

	function readLauncherInput(launcherId: string, input: Record<string, unknown>) {
		const { launcher, ui } = requireUiLauncher(launcherId);
		return { launcher, ui, ...normalizeFormNumbers(ui.launchConfigSchema.fields, input) };
	}

	const createLauncherContext = (
		processId: string,
		ctx: LauncherContext = {},
	): LauncherContext => ({
		...ctx,
		modelProfiles:
			ctx.modelProfiles ??
			options.getModelProfilesForProcess?.(processId) ??
			options.modelProfiles ??
			[],
	});

	async function resolveUiLauncher(
		launcherId: string,
		input: Record<string, unknown>,
		ctx: LauncherContext,
		preview: boolean,
	) {
		const { launcher, ui, input: values, errors } = readLauncherInput(launcherId, input);
		if (errors.length) return { ok: false as const, errors };
		const resolve = preview
			? (ui.resolvePreviewConfig ?? ui.resolveLaunchConfig)
			: ui.resolveLaunchConfig;
		const resolved = await resolve.call(
			ui,
			values,
			createLauncherContext(launcher.processDef.id, ctx),
		);
		if (!resolved.ok) return resolved;
		const result = buildResolvedProcessLauncher(
			launcher,
			resolved.launchConfig,
			options.commitMessages,
		);
		if (preview) result.launchPlan.preview = true;
		return {
			ok: true as const,
			launcher: result,
		};
	}

	function resolveUiReadiness(
		launcherId: string,
		input: Record<string, unknown>,
	): LauncherReadiness {
		const { ui, input: values } = readLauncherInput(launcherId, input);
		try {
			return ui.readiness?.(values) ?? { status: "ready", issues: [] };
		} catch {
			const correlationId = randomUUID();
			// Do not log exception messages: integration errors may contain credentials.
			options.logger?.warn(`Launcher readiness failed; correlationId=${correlationId}`);
			return {
				status: "blocked",
				issues: [
					{
						code: "launcher_readiness_failed",
						summary: "Configuration readiness could not be checked.",
						remediation: `Ask an operator to inspect the server logs. Reference: ${correlationId}`,
					},
				],
			};
		}
	}

	const uiLaunchers = [...launchers.values()].sort((a, b) =>
		a.summary.label.localeCompare(b.summary.label),
	);

	return {
		getUiLauncherMetadata(launcherId) {
			const launcher = launchers.get(launcherId);
			return launcher ? { ...launcher.summary } : null;
		},

		listUiLaunchers({ readiness = true } = {}) {
			return uiLaunchers.map(({ summary, definition }) => ({
				...summary,
				...(readiness && definition.ui.readiness
					? { readiness: resolveUiReadiness(summary.id, {}) }
					: {}),
			}));
		},

		resolveUiReadiness,

		async resolveUiDefaults(launcherId, ctx = {}) {
			const { launcher, ui } = requireUiLauncher(launcherId);
			return (await ui.resolveDefaults?.(createLauncherContext(launcher.processDef.id, ctx))) ?? {};
		},

		async resolveUiOptions(launcherId, input, ctx = {}) {
			const { launcher, ui, input: values } = readLauncherInput(launcherId, input);
			return (
				(await ui.resolveOptions?.(values, createLauncherContext(launcher.processDef.id, ctx))) ??
				{}
			);
		},

		async resolveUiRelaunchInput(launcherId, previousInput, ctx = {}) {
			const { launcher, ui } = requireUiLauncher(launcherId);
			const input = await ui.resolveRelaunchInput?.(
				{ ...previousInput },
				createLauncherContext(launcher.processDef.id, ctx),
			);
			return input ? { ...input } : { ...previousInput };
		},

		resolvePreparationChecks(launcherId, input, launchConfig) {
			const { ui, input: values } = readLauncherInput(launcherId, input);
			const checks = [...(ui.preparationChecks?.(values, launchConfig) ?? [])];
			if (ui.readiness) {
				checks.unshift({
					id: "launcher-readiness",
					label: "Check launcher configuration",
					async run() {
						const readiness = resolveUiReadiness(launcherId, input);
						if (readiness.status !== "ready") {
							const summary = readiness.issues
								.map((issue) => `${issue.summary} ${issue.remediation}`)
								.join(" ");
							throw new SafeLaunchPreparationError(
								"Launcher configuration is incomplete",
								summary || "Complete launcher configuration before launching.",
							);
						}
					},
				});
			}
			return validateLaunchPreparationChecks(checks, `Launcher '${launcherId}'`);
		},

		async resolveUiLauncher(launcherId, input, ctx = {}) {
			return resolveUiLauncher(launcherId, input, ctx, false);
		},
		async resolveUiLauncherPreview(launcherId, input, ctx = {}) {
			return resolveUiLauncher(launcherId, input, ctx, true);
		},
	};
}

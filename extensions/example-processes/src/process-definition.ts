import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import {
	automaticTurn,
	type Codec,
	createEmptyStructuralProcessState,
	defineProcess,
	type ExtensionProcessDefinition,
	externalTurn,
	type FormFieldDefinition,
	humanTurn,
	llmTurn,
	type OutcomeToolParameterSpec,
	type ProcessLauncherDefinition,
	type ProcessLeafOutcomeDefinition,
	requiredAssistantMarkdown,
	requiredOutcomeMarkdown,
	requiredString,
	type StructuralProcessState,
	structuralStateCodec,
	type TurnDefinitionRecord,
} from "@leitwerk-dev/process-sdk";
import { fileExternal } from "./file-external.js";

/** @internal */
interface PromptProcessParams {
	/** @internal */
	prompt: string;
}

const promptProcessParamsCodec: Codec<PromptProcessParams> = {
	parse(value) {
		const record =
			typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
		return { prompt: typeof record.prompt === "string" ? record.prompt : "" };
	},
	serialize(value) {
		return value;
	},
};

interface LauncherOptions {
	baseId: string;
	displayName: string;
	description: string;
	cardDescription: string;
	submitLabel?: string;
}

function promptLauncher(
	options: LauncherOptions & {
		processId: string;
		startTurnId: string;
		defaultPrompt?: string;
		titleLabel?: string;
		promptField?: FormFieldDefinition;
	},
): ProcessLauncherDefinition<PromptProcessParams> {
	const { baseId, processId, displayName, promptField, defaultPrompt = "" } = options;
	return {
		id: `${processId}.${baseId}_ui`,
		label: displayName,
		description: options.description,
		visibility: "ui",
		ui: {
			card: { title: displayName, description: options.cardDescription },
			launchConfigSchema: {
				id: `${baseId}_form`,
				title: displayName,
				fields: promptField ? [promptField] : [],
				submitLabel: options.submitLabel ?? "Run Prompt",
			},
			...(promptField && { resolveDefaults: () => ({ prompt: defaultPrompt }) }),
			resolveLaunchConfig(input) {
				const inputPrompt =
					promptField && typeof input.prompt === "string" ? input.prompt.trim() : "";
				const prompt = inputPrompt || defaultPrompt.trim();
				if (!prompt)
					return {
						ok: false,
						errors: [{ code: "required", fieldId: "prompt", message: "prompt is required" }],
					};
				return {
					ok: true,
					launchConfig: {
						processId,
						params: { prompt },
						titleSourceFields: [{ label: options.titleLabel ?? "Prompt", value: prompt }],
						startTurnId: options.startTurnId,
					},
				};
			},
		},
	};
}

function createMarkdownLeafOutcome(rendererId: string) {
	return {
		rendererId,
		capture(ctx) {
			const markdown = ctx.turnRecord?.turnResultMarkdown?.trim() ?? "";
			return {
				rendererId,
				schemaVersion: 1,
				props: {
					prompt: ctx.params.prompt,
					markdown: markdown.length > 0 ? markdown : null,
					leafEntryId: ctx.leaf.entryId,
					turnRecordId: ctx.leaf.turnRecordId,
				},
				fallbackMarkdown: markdown.length > 0 ? markdown : null,
			};
		},
	} satisfies ProcessLeafOutcomeDefinition<PromptProcessParams, StructuralProcessState>;
}

const done = {
	description: "Mark the prompt run as complete",
	complete: true,
	parameters: { summary: requiredString("Short summary of the result") },
};

function promptProcess(
	options: LauncherOptions & {
		completion: "turn_end" | "done_tool" | "external";
		placeholder: string;
		promptDescription: string;
	},
) {
	const { baseId, displayName, completion } = options;
	const processId = `${baseId}_process`;
	const useTool = completion === "done_tool";
	const entry = useTool ? "run_single_prompt_with_tool" : "run_single_prompt";
	const external = "await_external_prompt_completion";
	const turns: TurnDefinitionRecord<PromptProcessParams, StructuralProcessState> = {
		[entry]: llmTurn({
			description: "Run Prompt",
			availableTools: ["read", "bash", "edit", "write"],
			prompt: ({ params }) =>
				`Run the following one-shot operator prompt exactly once.\n\n${params.prompt}${useTool ? "\n\nWhen you are done, call the done tool with a short summary of the result." : ""}`,
			turnResultMarkdown: useTool ? requiredOutcomeMarkdown : requiredAssistantMarkdown,
			outcomes: useTool ? { done } : undefined,
			turnEnd: useTool
				? undefined
				: {
						outcome: "completed",
						...(completion === "external" ? { to: external } : { complete: true }),
					},
		}),
	};
	if (completion === "external")
		turns[external] = externalTurn<PromptProcessParams, StructuralProcessState>({
			description: "Wait for an external completion trigger after the single prompt finishes",
			routes: [
				{
					source: fileExternal.presence({
						path: "/tmp/complete-prompt",
						pollInterval: "1s",
						consume: "delete",
					}),
					complete: true,
				},
			],
		});
	return defineProcess<PromptProcessParams, StructuralProcessState>({
		id: processId,
		displayName,
		entry,
		turns,
		paramsCodec: promptProcessParamsCodec,
		stateCodec: structuralStateCodec,
		initialState: createEmptyStructuralProcessState,
		ui: {
			leafOutcome: createMarkdownLeafOutcome(
				`@leitwerk-dev/showcase-processes:${processId}.leaf_outcome`,
			),
		},
		launchers: [
			promptLauncher({
				...options,
				processId,
				startTurnId: entry,
				promptField: {
					id: "prompt",
					label: "Prompt",
					kind: "textarea",
					required: true,
					placeholder: options.placeholder,
					description: options.promptDescription,
				},
			}),
		],
	});
}

/** @internal */
export const singlePromptProcess = promptProcess({
	baseId: "single_prompt",
	completion: "turn_end",
	displayName: "Single Prompt",
	description: "Run one prompt and finish on turn end",
	cardDescription:
		"Run a one-shot prompt. The shared launcher shell chooses the model configuration.",
	placeholder: "Say hello.",
	promptDescription:
		"The exact prompt sent to Pi for this one-shot run. This version finishes when the assistant turn ends normally.",
});

/** @internal */
export const singlePromptWithToolProcess = promptProcess({
	baseId: "single_prompt_with_tool",
	completion: "done_tool",
	displayName: "Single Prompt + Done Tool",
	description: "Run one prompt and require an explicit done tool",
	cardDescription:
		"Run a one-shot prompt and force an explicit done tool call. The shared launcher shell chooses the model configuration.",
	placeholder: "Say hello, then call the done tool with a short summary.",
	promptDescription:
		"The exact prompt sent to Pi for this one-shot run. This version requires the explicit done outcome tool.",
	submitLabel: "Run Prompt + Tool",
});

/** @internal */
export const singlePromptExternalCompleteProcess = promptProcess({
	baseId: "single_prompt_external_complete",
	completion: "external",
	displayName: "Single Prompt + External Complete",
	description: "Run one prompt, then wait for the external complete trigger file",
	cardDescription:
		"Run a one-shot prompt, preserve its result in the chronicle, and finish only when the external completion trigger fires.",
	placeholder: "Say hello, then wait for the external completion file.",
	promptDescription:
		"The prompt runs once. After it finishes, the process waits for the configured prompt-complete trigger file (default: /tmp/complete-prompt).",
});

type SmokeRunFn = (ctx: {
	params: PromptProcessParams;
}) =>
	| { params: Record<string, unknown>; markdown: string }
	| Promise<{ params: Record<string, unknown>; markdown: string }>;

/**
 * Builds one of the Kubernetes smoke fixtures: an automatic worker run turn that
 * hands off to a wait turn with a `complete` action (and an optional `run_again`
 * action), plus a UI launcher. The three fixtures share this skeleton and differ
 * only in their ids, run body, and outcome parameter shape.
 */
function defineK8sSmokeProcess(
	args: LauncherOptions & {
		runTurnDescription: string;
		outcomeDescription: string;
		parameters?: Record<string, OutcomeToolParameterSpec>;
		waitDescription: string;
		waitCommentary?: string;
		runAgain?: { label: string; description: string };
		completeLabel: string;
		promptLabel?: string;
		defaultPrompt: string;
		run: SmokeRunFn;
	},
): ExtensionProcessDefinition<PromptProcessParams, StructuralProcessState> {
	const processId = `${args.baseId}_process`;
	const runTurnId = `${args.baseId}_run`;
	const waitTurnId = `${args.baseId}_wait`;

	return defineProcess<PromptProcessParams, StructuralProcessState>({
		id: processId,
		displayName: args.displayName,
		entry: runTurnId,
		paramsCodec: promptProcessParamsCodec,
		stateCodec: structuralStateCodec,
		initialState: createEmptyStructuralProcessState,
		turns: {
			[runTurnId]: automaticTurn({
				description: args.runTurnDescription,
				run: async (ctx) => ({ outcome: "ready", ...(await args.run(ctx)) }),
				outcomes: {
					ready: {
						description: args.outcomeDescription,
						parameters: args.parameters ?? {},
						to: waitTurnId,
					},
				},
			}),
			[waitTurnId]: humanTurn({
				description: args.waitDescription,
				commentary: args.waitCommentary,
				actions: {
					...(args.runAgain
						? {
								run_again: { ...args.runAgain, acceptanceState: "neutral" as const, to: runTurnId },
							}
						: {}),
					complete: { label: args.completeLabel, acceptanceState: "accepted", complete: true },
				},
			}),
		},
		launchers: [
			promptLauncher({
				...args,
				processId,
				startTurnId: runTurnId,
				titleLabel: "Smoke",
				promptField: args.promptLabel
					? { id: "prompt", label: args.promptLabel, kind: "text", required: true }
					: undefined,
			}),
		],
	});
}

/** @internal */
export const k8sSmokeProcess = defineK8sSmokeProcess({
	baseId: "k8s_smoke",
	displayName: "Kubernetes Smoke",
	runTurnDescription: "Run a deterministic worker-side Kubernetes smoke step",
	outcomeDescription: "The worker-side smoke step completed",
	parameters: { prompt: { type: "string", description: "The smoke prompt" } },
	waitDescription: "Wait after the Kubernetes smoke worker step",
	waitCommentary: "The smoke worker is idle; actions can respawn it on the retained PVC.",
	runAgain: { label: "Run smoke again", description: "Select the worker-side smoke turn again." },
	completeLabel: "Complete smoke",
	description: "Run a deterministic worker-backed Kubernetes smoke process",
	cardDescription: "Creates a worker pod/PVC and then waits for a follow-up action.",
	submitLabel: "Run smoke",
	promptLabel: "Smoke prompt",
	defaultPrompt: "kind smoke",
	run: (ctx) => ({
		params: { prompt: ctx.params.prompt },
		markdown: `Kubernetes smoke worker ran: ${ctx.params.prompt}`,
	}),
});

/** @internal */
export const k8sSmokeSpecializedProcess = defineK8sSmokeProcess({
	baseId: "k8s_smoke_specialized",
	displayName: "Kubernetes Specialized Smoke",
	runTurnDescription: "Verify the specialized Kubernetes worker image tool path",
	outcomeDescription: "The specialized image tool ran",
	parameters: { output: requiredString("Tool output") },
	waitDescription: "Wait after specialized image verification",
	waitCommentary: "The specialized Kubernetes image was selected and executed its smoke tool.",
	completeLabel: "Complete specialized smoke",
	description: "Run a deterministic worker-backed process on the specialized smoke image",
	cardDescription: "Validates runtime-profile image selection with a deterministic tool.",
	submitLabel: "Run specialized smoke",
	defaultPrompt: "specialized",
	run: () => {
		const output = execFileSync("leitwerk-specialized-tool", { encoding: "utf8" }).trim();
		return { params: { output }, markdown: output };
	},
});

/** @internal */
export const k8sSmokeLongProcess = defineK8sSmokeProcess({
	baseId: "k8s_smoke_long",
	displayName: "Kubernetes Long Smoke",
	runTurnDescription: "Stay busy long enough for server restart adoption tests",
	outcomeDescription: "The long smoke step completed",
	waitDescription: "Wait after long smoke",
	completeLabel: "Complete long smoke",
	description: "Run a long worker-backed process for server restart adoption tests",
	cardDescription: "Keeps a worker pod busy while the server restarts.",
	submitLabel: "Run long smoke",
	defaultPrompt: "long",
	run: async () => {
		await delay(90_000);
		return { params: {}, markdown: "long smoke completed" };
	},
});

import {
	type Codec,
	createEmptyStructuralProcessState,
	defineProcess,
	humanTurn,
	type LeitwerkExtensionModule,
	llmTurn,
	requiredAssistantMarkdown,
	type StructuralProcessState,
	structuralStateCodec,
} from "@leitwerk-dev/process-sdk";

interface Params {
	prompt: string;
}

const paramsCodec: Codec<Params> = {
	parse(value) {
		if (
			typeof value !== "object" ||
			value === null ||
			!("prompt" in value) ||
			typeof value.prompt !== "string" ||
			value.prompt.trim() === ""
		) {
			throw new Error("prompt must be a nonempty string");
		}
		return { prompt: value.prompt.trim() };
	},
	serialize(value) {
		return { prompt: value.prompt };
	},
};

/** @internal */
export const firstProcess = defineProcess<Params, StructuralProcessState>({
	id: "first_process",
	displayName: "First Process",
	entry: "draft",
	happyPath: ["draft", "review"],
	paramsCodec,
	stateCodec: structuralStateCodec,
	initialState: () => createEmptyStructuralProcessState(),
	turns: {
		draft: llmTurn({
			description: "Draft a response",
			prompt: (ctx) => ctx.params.prompt,
			turnResultMarkdown: requiredAssistantMarkdown,
			publishedProduct: "draft",
			turnEnd: { outcome: "draft", to: "review" },
		}),
		review: humanTurn({
			description: "Review the response",
			reviewProduct: "draft",
			actions: {
				accept: { label: "Accept", acceptanceState: "accepted", complete: true },
			},
		}),
	},
	launchers: [
		{
			id: "first_process.start",
			label: "First Process",
			description: "Draft a response and review it",
			visibility: "ui",
			ui: {
				card: { title: "First Process", description: "Draft, then review" },
				launchConfigSchema: {
					id: "first_process_input",
					title: "Start a draft",
					fields: [{ id: "prompt", label: "Prompt", kind: "textarea", required: true }],
					submitLabel: "Start",
				},
				resolveLaunchConfig(input) {
					if (typeof input.prompt !== "string" || input.prompt.trim() === "") {
						return {
							ok: false,
							errors: [{ code: "required", fieldId: "prompt", message: "Enter a prompt" }],
						};
					}
					return {
						ok: true,
						launchConfig: {
							processId: "first_process",
							startTurnId: "draft",
							params: paramsCodec.parse(input),
						},
					};
				},
			},
		},
	],
});

const extension: LeitwerkExtensionModule = {
	manifest: { id: "first-process", version: "0.1.0" },
	setupCatalog(api) {
		api.registerProcess(firstProcess);
	},
};

/** @internal */
export default extension;

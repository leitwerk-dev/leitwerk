import { rm } from "node:fs/promises";
import type { ExtensionProcessDefinition } from "@leitwerk-dev/process-sdk";
import {
	createEmptyStructuralProcessState,
	defineProcess,
	humanTurn,
	llmTurn,
	requiredAssistantMarkdown,
	revisionAction,
} from "@leitwerk-dev/process-sdk";
import { followupForm, processAnalysisActionIds } from "./actions.js";
import {
	type ProcessAnalysisParams,
	processAnalysisParamsCodec,
	validateProcessAnalysisLaunchInput,
} from "./params.js";
import { getProcessAnalysisRuntime } from "./server-runtime.js";
import { resolveProcessSnapshotDirectory } from "./snapshot-downloader.js";
import {
	type ProcessAnalysisSnapshotState,
	type ProcessAnalysisState,
	parseProcessAnalysisSnapshotState,
	processAnalysisStateCodec,
} from "./state.js";
import { processAnalysisDownloadSnapshotTool } from "./tools.js";

const turnIds = {
	/** @internal */
	analyzeProcess: "analyze_process",
	/** @internal */
	analysisDecision: "analysis_decision",
} as const;
const products = { analysis: "analysis" } as const;

function analysisPrompt(ctx: {
	params: ProcessAnalysisParams;
	prepared: ProcessAnalysisSnapshotState;
}): string {
	const snapshot = ctx.prepared;
	return [
		"Analyze the referenced leitwerk process for the operator.",
		"You are in read-only analysis mode. Use only read-only inspection via read, bash, or codemode. Do not modify files.",
		"Run from the server launch directory shown below. Code/repo inspection must happen only from that analysis directory. Limit process-specific evidence to the downloaded snapshot directory unless the operator asks for repository code inspection.",
		`Original instruction:\n${ctx.params.instruction}`,
		`Snapshot directory: ${snapshot.snapshotDir}\nAnalysis directory: ${ctx.params.analysisCwd}\nSource: ${snapshot.apiUrl}`,
		"Publish a concise analysis with: findings, evidence, likely root cause, and recommended next steps. If a repository change is needed, include implementation guidance suitable for handoff.",
	].join("\n\n");
}

const analyzeTurn = llmTurn<
	ProcessAnalysisParams,
	ProcessAnalysisState,
	string,
	ProcessAnalysisSnapshotState
>({
	description: "Analyze process",
	integrationTools: [processAnalysisDownloadSnapshotTool],
	availableTools: ["read", "bash", "codemode"],
	prepare: async (ctx) => {
		ctx.reportProgress({
			title: "Analysis preparation",
			steps: [
				{ id: "download_snapshot", label: "Download process snapshot", status: "in_progress" },
			],
		});
		const result = await ctx.callIntegrationTool(processAnalysisDownloadSnapshotTool, {
			processRef: ctx.params.processRef,
		});
		const snapshot = parseProcessAnalysisSnapshotState(result);
		if (!snapshot) throw new Error("Snapshot tool returned an invalid process snapshot");
		ctx.reportProgress({
			title: "Analysis preparation",
			steps: [{ id: "download_snapshot", label: "Download process snapshot", status: "completed" }],
		});
		return snapshot;
	},
	prompt: analysisPrompt,
	publishedProduct: products.analysis,
	turnResultMarkdown: requiredAssistantMarkdown,
	turnEnd: { outcome: products.analysis, to: turnIds.analysisDecision },
});

const reviseAnalysis = (label: string) =>
	revisionAction<ProcessAnalysisParams, ProcessAnalysisState>({
		label,
		acceptanceState: "neutral",
		form: followupForm,
		to: turnIds.analyzeProcess,
		queueTarget: { productName: products.analysis },
		schedulable: true,
	});

const decisionTurn = humanTurn<ProcessAnalysisParams, ProcessAnalysisState>({
	description: "Review process analysis",
	reviewProduct: products.analysis,
	commentary: "Ask follow-up questions, refine the analysis, or refresh the snapshot.",
	actions: {
		[processAnalysisActionIds.completeAnalysis]: {
			label: "Complete analysis",
			acceptanceState: "accepted",
			complete: true,
		},
		[processAnalysisActionIds.askFollowup]: reviseAnalysis("Ask follow-up"),
		[processAnalysisActionIds.refineAnalysis]: reviseAnalysis("Refine analysis"),
		[processAnalysisActionIds.refreshSnapshot]: {
			label: "Refresh snapshot",
			acceptanceState: "neutral",
			to: turnIds.analyzeProcess,
		},
	},
});

/** @internal */
export function createProcessAnalysisProcess(): ExtensionProcessDefinition<
	ProcessAnalysisParams,
	ProcessAnalysisState
> {
	return defineProcess<ProcessAnalysisParams, ProcessAnalysisState>({
		id: "process_analysis_process",
		displayName: "Process Analysis",
		entry: turnIds.analyzeProcess,
		paramsCodec: processAnalysisParamsCodec,
		stateCodec: processAnalysisStateCodec,
		piConfig: { sessionCwdTemplate: "{{{analysisCwd}}}" },
		initialState: () => ({ ...createEmptyStructuralProcessState(), snapshot: null }),
		turns: { [turnIds.analyzeProcess]: analyzeTurn, [turnIds.analysisDecision]: decisionTurn },
		server: {
			cleanupHandlers: [
				async (ctx) => {
					let snapshotDir = ctx.state.snapshot?.snapshotDir ?? null;
					if (!snapshotDir) {
						try {
							snapshotDir = resolveProcessSnapshotDirectory({
								analysisProcessId: ctx.process.id,
								processRef: ctx.params.processRef,
							}).baseDir;
						} catch {
							return { state: { ...ctx.state, snapshot: null } };
						}
					}
					await rm(snapshotDir, { recursive: true, force: true });
					return { state: { ...ctx.state, snapshot: null } };
				},
			],
		},
		launchers: [
			{
				id: "process_analysis_process.ui_launcher",
				label: "Process Analysis",
				description: "Download an leitwerk process snapshot and analyze it read-only.",
				visibility: "ui",
				ui: {
					card: { title: "Process Analysis", description: "Analyze another process by id or URL." },
					launchConfigSchema: {
						id: "process_analysis_form",
						title: "Process Analysis",
						fields: [
							{
								id: "processRef",
								label: "Process id or URL",
								kind: "text",
								required: true,
								rememberRecentValues: true,
							},
							{ id: "instruction", label: "What to analyze", kind: "textarea", required: true },
						],
						submitLabel: "Start analysis",
					},
					resolveDefaults() {
						return { processRef: "", instruction: "" };
					},
					resolveLaunchConfig(input) {
						const validated = validateProcessAnalysisLaunchInput(input);
						if (!validated.ok) return { ok: false, errors: validated.errors };
						const runtime = getProcessAnalysisRuntime();
						return {
							ok: true,
							launchConfig: {
								processId: "process_analysis_process",
								params: { ...validated.value, analysisCwd: runtime.analysisCwd },
								startTurnId: turnIds.analyzeProcess,
								titleSourceFields: [
									{ label: "Analysis instruction", value: validated.value.instruction },
								],
							},
						};
					},
				},
			},
		],
	});
}

/** @internal */
export const processAnalysisProcess = createProcessAnalysisProcess();

/** @internal */
export const processAnalysisTurnIds = turnIds;

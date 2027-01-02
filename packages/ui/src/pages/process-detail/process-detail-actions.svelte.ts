import type {
	ProcessActionModelPreview,
	ProcessActionSummary,
} from "@leitwerk-dev/protocol/http-contracts";
import { tick, untrack } from "svelte";
import {
	type ActionConfirmation,
	actionPresentation,
	findQuickActionField,
} from "../../chronicle/lib/action-bindings.js";
import { scheduleDateTimeToIso } from "../../components/launcher-schedule.js";
import {
	deleteFutureExecution,
	fetchProcessActionModelPreview,
	type ProcessDetailData,
	postProcessAbortTurn,
	postProcessAction,
	postProcessRetry,
	postProcessStartupRetry,
	postProcessTurnContinue,
	updateScheduledAction,
} from "../../lib/api.js";
import { LatestRequest } from "../../lib/latest-request.svelte.js";
import { onSettingsChanged } from "../../lib/settings.js";
import { showCommittedWarning } from "../../lib/toasts.svelte.js";
import { createProcessDetailActionDrafts } from "./process-detail-action-drafts.svelte.js";

type ProviderOptions = Readonly<Record<string, string>>;
type Mode = "defaults" | "settings";
type Command =
	| { kind: "action"; actionId: string; mode?: Mode }
	| { kind: "continue"; turnRecordId: string }
	| { kind: "retry" | "startup" | "abort" | "cancel" };

interface ActionRunOptions {
	nextTurnModelProfileId?: string | null;
	schedule?: { mode: "now" | "once"; runAt?: string | null };
}
function preferredActionId(actions: readonly ProcessActionSummary[]): string | null {
	return actions.find((action) => findQuickActionField(action))?.id ?? actions[0]?.id ?? null;
}
export type ProcessDetailActions = ReturnType<typeof createProcessDetailActions>;

export function createProcessDetailActions(args: {
	get instanceId(): string;
	get detail(): ProcessDetailData | null;
	reload: () => Promise<void>;
}) {
	const isTerminalProcess = $derived.by(() => {
		const lifecycleStatus = args.detail?.process.lifecycleStatus ?? null;
		return lifecycleStatus === "completed" || lifecycleStatus === "aborted";
	});
	const scheduledActionDetail = $derived(args.detail?.scheduledAction ?? null);
	const liveActions = $derived(isTerminalProcess ? [] : (args.detail?.actions ?? []));
	const decisionKey = $derived.by(() => {
		const detail = args.detail;
		return JSON.stringify([
			detail?.process.id,
			detail?.process.selectedTurnId,
			detail?.process.planRevision,
			detail?.timeline.turns.at(-1)?.id,
		]);
	});
	let actionReceipt = $state<{
		instanceId: string;
		decisionKey: string;
		confirmation: ActionConfirmation;
		leftDecision: boolean;
	} | null>(null);
	const actionConfirmation = $derived(
		actionReceipt &&
			actionReceipt.instanceId === args.instanceId &&
			!scheduledActionDetail &&
			(liveActions.length === 0 ||
				(!actionReceipt.leftDecision && actionReceipt.decisionKey === decisionKey))
			? actionReceipt.confirmation
			: null,
	);
	const availableActions = $derived(actionConfirmation ? [] : liveActions);
	$effect(() => {
		if (!actionReceipt) return;
		if (scheduledActionDetail || (liveActions.length > 0 && !actionConfirmation)) {
			actionReceipt = null;
		} else if (liveActions.length === 0) {
			actionReceipt.leftDecision = true;
		}
	});

	const scope = $derived(
		JSON.stringify([
			decisionKey,
			scheduledActionDetail?.id,
			scheduledActionDetail?.actionId,
			scheduledActionDetail?.action.supportsScheduling,
			scheduledActionDetail?.nextRunAt,
			scheduledActionDetail?.input,
			scheduledActionDetail?.nextTurnModelProfileId,
		]),
	);
	let selection = $state<{ actionId: string; expanded: boolean } | null>(null);
	const editingScheduledActionId = $derived(selection ? (scheduledActionDetail?.id ?? null) : null);
	const actionSectionActions = $derived(
		scheduledActionDetail
			? editingScheduledActionId
				? [scheduledActionDetail.action]
				: []
			: availableActions,
	);
	const selectedActionId = $derived(selection?.actionId ?? preferredActionId(actionSectionActions));
	const openActionFormId = $derived(selection?.expanded ? selection.actionId : null);
	const selectedAction = $derived(
		actionSectionActions.find((action) => action.id === selectedActionId),
	);
	const drafts = createProcessDetailActionDrafts({
		get scheduledAction() {
			return scheduledActionDetail;
		},
		get editingScheduledActionId() {
			return editingScheduledActionId;
		},
	});

	let pending = $state.raw<Command | null>(null);
	type Failure = Command & { message: string };
	let failures = $state.raw<Partial<Record<Command["kind"], Failure>>>({});

	async function dispatch<Result>(
		command: Command,
		work: () => Promise<Result>,
		fallback: string,
		committed?: (result: Result) => void,
	) {
		if (pending) return;
		pending = command;
		failures = { ...failures, [command.kind]: undefined };
		if (command.kind === "continue") failures = { ...failures, retry: undefined };
		let result: Result;
		try {
			result = await work();
		} catch (error) {
			if (pending === command)
				failures = {
					...failures,
					[command.kind]: {
						...command,
						message: error instanceof Error ? error.message : fallback,
					},
				};
			if (pending === command) pending = null;
			return;
		}
		if (pending !== command) return;
		try {
			committed?.(result);
			await args.reload();
		} finally {
			if (pending === command) pending = null;
		}
	}

	const previewRequest = new LatestRequest("We couldn't refresh the action model preview");
	let preview = $state.raw<ProcessActionModelPreview | null>(null);
	let previewWork: Promise<void> | null = null;
	let previewDraft = $state.raw<{
		scope: string;
		actionId: string;
		input: Record<string, unknown>;
	} | null>(null);
	const previewInput = $derived(
		previewDraft && previewDraft.scope === scope && previewDraft.actionId === selectedAction?.id
			? previewDraft.input
			: null,
	);
	let settingsVersion = $state(0);
	$effect(() =>
		onSettingsChanged(() => {
			settingsVersion++;
			void args.reload();
		}, true),
	);

	function commitActionPreview(actionId: string) {
		if (selectedAction && selectedAction.id === actionId)
			previewDraft = { scope, actionId, input: drafts.buildActionPayload(selectedAction) };
	}

	// A quick action keeps its selected model when the detailed form closes.
	const previewKey = $derived(
		selectedAction?.supportsNextTurnModelOverride &&
			previewInput &&
			(openActionFormId || drafts.getActionModelOverrideValue(selectedAction.id))
			? JSON.stringify([scope, settingsVersion, selectedAction.id, previewInput])
			: null,
	);
	$effect(() => {
		const key = previewKey;
		if (!key) return;
		const draft = untrack(() => previewDraft);
		if (!draft) return;
		const { actionId: id, input } = draft;
		const instanceId = args.instanceId;
		previewWork = previewRequest.run(
			async (isCurrent) => {
				const value = await fetchProcessActionModelPreview(instanceId, id, input);
				if (isCurrent()) preview = value;
			},
			true,
			key,
		);
		return () => {
			previewRequest.invalidate();
			previewWork = null;
		};
	});
	const openActionModelPreviewLoading = $derived(
		previewKey !== null && (previewKey !== previewRequest.key || previewRequest.loading),
	);
	const openActionModelPreview = $derived.by((): ProcessActionModelPreview | null => {
		if (!previewKey || openActionModelPreviewLoading) return null;
		if (previewRequest.error)
			return {
				kind: "unavailable",
				turnId: null,
				description: null,
				unavailableReason: "action_failed",
				unavailableMessage: previewRequest.error,
			};
		return preview;
	});

	function resetDecision() {
		drafts.reset();
		pending = null;
		failures = {};
		selection = null;
		previewDraft = null;
		preview = null;
		previewRequest.invalidate();
	}
	function reset() {
		resetDecision();
		actionReceipt = null;
	}

	$effect(() => {
		scope;
		untrack(resetDecision);
	});
	$effect(() => {
		if (selection && !actionSectionActions.some((action) => action.id === selection?.actionId)) {
			selection = null;
			failures = {};
		}
	});

	function selectAction(actionId: string, expanded = false) {
		if (pending || !actionSectionActions.some((action) => action.id === actionId)) return;
		failures = {};
		selection = { actionId, expanded };
		commitActionPreview(actionId);
	}
	function expandActionForm(actionId: string) {
		selectAction(actionId, true);
	}
	function editScheduledAction() {
		if (!scheduledActionDetail?.action.supportsScheduling || pending) return;
		failures = {};
		selection = { actionId: scheduledActionDetail.action.id, expanded: true };
		commitActionPreview(selection.actionId);
	}
	function collapseActionForm() {
		if (pending || !openActionFormId || !selectedAction) return;
		if (actionPresentation(selectedAction, Boolean(editingScheduledActionId)) === "split")
			drafts.discardActionDraft(selectedAction.id);
		selectAction(selectedAction.id);
	}

	function setActionFieldValue(
		actionId: string,
		field: Parameters<typeof drafts.setActionFieldValue>[1],
		value: string | number | boolean,
	) {
		drafts.setActionFieldValue(actionId, field, value);
		if (field.kind !== "text" && field.kind !== "textarea") commitActionPreview(actionId);
	}

	function submissionOptions(
		action: ProcessActionSummary,
		input: Record<string, unknown>,
		mode?: Mode,
	): ActionRunOptions {
		if (mode === "defaults") return { schedule: { mode: "now" } };
		const selected = drafts.getActionModelOverrideValue(action.id).trim();
		const matches =
			selectedAction?.id === action.id && JSON.stringify(input) === JSON.stringify(previewInput);
		const currentPreview = matches ? openActionModelPreview : null;
		const applicable =
			currentPreview?.kind === "llm_turn" ||
			(editingScheduledActionId && currentPreview?.kind !== "not_applicable");
		if (selected && !applicable && currentPreview?.kind !== "not_applicable")
			throw new Error("The selected model cannot be used until its preview is available.");
		const options: ActionRunOptions =
			selected && applicable ? { nextTurnModelProfileId: selected } : {};
		if (action.supportsScheduling) {
			options.schedule =
				drafts.getActionScheduleMode(action.id) === "now"
					? { mode: "now" }
					: {
							mode: "once",
							runAt: scheduleDateTimeToIso(drafts.getActionScheduledAtLocalParts(action.id)),
						};
		}
		return options;
	}

	async function submitActionDecision(action: ProcessActionSummary, mode?: Mode) {
		if (!actionSectionActions.some((candidate) => candidate.id === action.id)) return;
		const split = actionPresentation(action, Boolean(editingScheduledActionId)) === "split";
		if (pending || (mode && !split)) return;
		const override = drafts.getActionModelOverrideValue(action.id);
		if (override && !editingScheduledActionId && mode !== "defaults") {
			// A keyboard submission may leave focus in an edited field. Join the
			// same preview as blur, and never submit if the operator edits again.
			const previous = previewKey;
			commitActionPreview(action.id);
			if (openActionModelPreviewLoading) {
				if (previewKey === previous) return;
				const requested = previewKey;
				const submittedSelection = selection;
				const draftIsCurrent = drafts.trackDraft();
				await tick();
				const work = previewWork;
				if (!work || previewKey !== requested) return;
				await work;
				if (
					work !== previewWork ||
					requested !== previewKey ||
					selection !== submittedSelection ||
					!draftIsCurrent()
				)
					return;
			}
		}
		const instanceId = args.instanceId;
		const submittedScope = scope;
		await dispatch(
			{ kind: "action", actionId: action.id, mode },
			async () => {
				const input = mode === "defaults" ? {} : drafts.buildActionPayload(action);
				const opts = submissionOptions(action, input, mode);
				const result = editingScheduledActionId
					? await updateScheduledAction(editingScheduledActionId, input, {
							schedule: opts.schedule ?? { mode: "now" },
							nextTurnModelProfileId: opts.nextTurnModelProfileId ?? null,
						})
					: await postProcessAction(instanceId, action.id, input, opts);
				if (split && result.kind === "success" && scope === submittedScope)
					return { usedDefaults: !opts.nextTurnModelProfileId, warning: result.warning };
				showCommittedWarning(result.warning, instanceId);
				return null;
			},
			`Couldn't run "${action.label}"`,
			(confirmation) => {
				if (confirmation)
					actionReceipt = {
						instanceId: args.instanceId,
						decisionKey,
						leftDecision: false,
						confirmation,
					};
				drafts.reset();
				selection = null;
			},
		);
	}
	async function cancelScheduledAction() {
		const scheduled = scheduledActionDetail;
		const instanceId = args.instanceId;
		if (scheduled)
			await dispatch(
				{ kind: "cancel" },
				async () => showCommittedWarning(await deleteFutureExecution(scheduled.id), instanceId),
				"Couldn't cancel this scheduled action",
			);
	}
	async function continueFailedTurn(
		turnRecordId: string,
		prompt?: string | null,
		profile?: string | null,
		options?: ProviderOptions,
	) {
		return dispatch(
			{ kind: "continue", turnRecordId },
			() =>
				postProcessTurnContinue(
					args.instanceId,
					turnRecordId,
					prompt ?? undefined,
					profile,
					options,
				),
			"Couldn't continue this failed turn",
		);
	}
	async function retryFailedTurn(profile?: string | null, options?: ProviderOptions) {
		return dispatch(
			{ kind: "retry" },
			() => postProcessRetry(args.instanceId, profile, options),
			"Couldn't retry this failed turn",
		);
	}
	async function retryStartup(
		startRecordId: string,
		profile?: string | null,
		options?: ProviderOptions,
	) {
		return dispatch(
			{ kind: "startup" },
			() => postProcessStartupRetry(args.instanceId, startRecordId, profile, options),
			"Couldn't retry worker startup",
		);
	}
	async function abortRunningTurn() {
		return dispatch(
			{ kind: "abort" },
			() => postProcessAbortTurn(args.instanceId),
			"Couldn't stop this turn",
		);
	}
	function actionFieldDomId(actionId: string, fieldId: string): string {
		return `process-action-${actionId.replace(/[^a-zA-Z0-9_-]/g, "_")}-${fieldId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
	}

	return {
		get actionSubmissionMode() {
			return pending?.kind === "action" ? (pending.mode ?? null) : null;
		},
		get actionConfirmation() {
			return actionConfirmation;
		},
		get editingScheduledActionId() {
			return editingScheduledActionId;
		},
		get selectedActionId() {
			return selectedActionId;
		},
		get openActionFormId() {
			return openActionFormId;
		},
		get availableActions() {
			return availableActions;
		},
		get actionSectionActions() {
			return actionSectionActions;
		},
		get openActionModelPreview() {
			return openActionModelPreview;
		},
		get openActionModelPreviewLoading() {
			return openActionModelPreviewLoading;
		},
		get actionBusyId() {
			if (!pending) return null;
			return pending.kind === "action" ? pending.actionId : "__global__";
		},
		get actionError() {
			return failures.action?.message ?? null;
		},
		get continueBusyTurnRecordId() {
			return pending?.kind === "continue" ? pending.turnRecordId : null;
		},
		get continueError() {
			return failures.continue?.kind === "continue" ? failures.continue : null;
		},
		get retryBusy() {
			return pending?.kind === "retry";
		},
		get retryError() {
			return failures.retry?.message ?? null;
		},
		get startupRetryBusy() {
			return pending?.kind === "startup";
		},
		get startupRetryError() {
			return failures.startup?.message ?? null;
		},
		get abortTurnBusy() {
			return pending?.kind === "abort";
		},
		get abortTurnError() {
			return failures.abort?.message ?? null;
		},
		get scheduledActionBusy() {
			return pending?.kind === "cancel";
		},
		get scheduledActionError() {
			return failures.cancel?.message ?? null;
		},
		...drafts,
		setActionFieldValue,
		commitActionPreview,
		actionFieldDomId,
		selectAction,
		expandActionForm,
		collapseActionForm,
		submitActionDecision,
		editScheduledAction,
		cancelScheduledAction,
		continueFailedTurn,
		retryFailedTurn,
		retryStartup,
		abortRunningTurn,
		reset,
	};
}

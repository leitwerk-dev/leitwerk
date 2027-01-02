import { normalizeFormNumbers } from "@leitwerk-dev/protocol/form-contract";
import type {
	ProcessActionFieldDefinition,
	ProcessActionSummary,
	ScheduledActionDetail,
} from "@leitwerk-dev/protocol/http-contracts";
import {
	localScheduleDateTime,
	prefillScheduleDateTime,
	type ScheduleDateTime,
} from "../../components/launcher-schedule.js";

interface ActionDraft {
	fields?: Record<string, string | number | boolean>;
	nextTurnModelProfileId?: string;
	schedule?: {
		mode: "now" | "once";
		localParts: ScheduleDateTime;
	};
}

function defaultActionFieldValue(field: ProcessActionFieldDefinition): string | boolean {
	return field.kind === "boolean" ? false : "";
}

export function createProcessDetailActionDrafts(args: {
	get scheduledAction(): ScheduledActionDetail | null;
	get editingScheduledActionId(): string | null;
}) {
	let drafts = $state.raw<{ byId: Record<string, ActionDraft>; primaryPrompt?: string }>({
		byId: {},
	});

	function trackDraft() {
		const submitted = drafts;
		return () => drafts === submitted;
	}

	function scheduledActionDefault(actionId: string): ScheduledActionDetail | null {
		const scheduledAction = args.scheduledAction;
		if (
			!scheduledAction ||
			args.editingScheduledActionId !== scheduledAction.id ||
			scheduledAction.action.id !== actionId
		) {
			return null;
		}
		return scheduledAction;
	}

	function getDraft(actionId: string): ActionDraft {
		return drafts.byId[actionId] ?? {};
	}

	function discardActionDraft(actionId: string) {
		const byId = { ...drafts.byId };
		delete byId[actionId];
		drafts = { ...drafts, byId };
	}

	function setDraft(actionId: string, updater: (draft: ActionDraft) => ActionDraft) {
		drafts = {
			...drafts,
			byId: { ...drafts.byId, [actionId]: updater(getDraft(actionId)) },
		};
	}

	function getActionFieldValue(
		actionId: string,
		field: ProcessActionFieldDefinition,
	): string | number | boolean {
		if (field.primaryPrompt && drafts.primaryPrompt !== undefined) return drafts.primaryPrompt;
		const draftValue = getDraft(actionId).fields?.[field.id];
		if (draftValue !== undefined) return draftValue;
		const scheduledValue = scheduledActionDefault(actionId)?.input[field.id];
		if (scheduledValue !== undefined) return scheduledValue as string | number | boolean;
		return defaultActionFieldValue(field);
	}

	function setActionFieldValue(
		actionId: string,
		field: ProcessActionFieldDefinition,
		value: string | number | boolean,
	) {
		if (field.primaryPrompt) {
			drafts = { ...drafts, primaryPrompt: String(value) };
			return;
		}
		setDraft(actionId, (draft) => ({
			...draft,
			fields: { ...(draft.fields ?? {}), [field.id]: value },
		}));
	}

	function buildActionPayload(action: ProcessActionSummary): Record<string, unknown> {
		const fields = action.form?.fields ?? [];
		const values = Object.fromEntries(
			fields.map((field) => [field.id, getActionFieldValue(action.id, field)]),
		);
		return normalizeFormNumbers(fields, values).input;
	}

	function reset() {
		drafts = { byId: {} };
	}

	function getActionModelOverrideValue(actionId: string): string {
		return (
			getDraft(actionId).nextTurnModelProfileId ??
			scheduledActionDefault(actionId)?.nextTurnModelProfileId ??
			""
		);
	}

	function setActionModelOverrideValue(actionId: string, value: string) {
		setDraft(actionId, (draft) => ({ ...draft, nextTurnModelProfileId: value }));
	}

	function getActionScheduleMode(actionId: string): "now" | "once" {
		return getDraft(actionId).schedule?.mode ?? (scheduledActionDefault(actionId) ? "once" : "now");
	}

	function getActionScheduledAtLocalParts(actionId: string): ScheduleDateTime {
		const draft = getDraft(actionId).schedule;
		if (draft) return draft.localParts;
		return localScheduleDateTime(scheduledActionDefault(actionId)?.nextRunAt);
	}

	function setActionScheduleMode(actionId: string, mode: "now" | "once") {
		const current = getActionScheduledAtLocalParts(actionId);
		const localParts = mode === "once" ? prefillScheduleDateTime(current) : current;
		setDraft(actionId, (draft) => ({ ...draft, schedule: { mode, localParts } }));
	}

	function setActionScheduledAtLocalParts(actionId: string, localParts: ScheduleDateTime) {
		setDraft(actionId, (draft) => ({ ...draft, schedule: { mode: "once", localParts } }));
	}

	return {
		trackDraft,
		discardActionDraft,
		getActionFieldValue,
		setActionFieldValue,
		buildActionPayload,
		reset,
		getActionModelOverrideValue,
		setActionModelOverrideValue,
		getActionScheduleMode,
		setActionScheduleMode,
		getActionScheduledAtLocalParts,
		setActionScheduledAtLocalParts,
	};
}

import type {
	ProcessActionFieldDefinition,
	ProcessActionModelPreview,
	ProcessActionSummary,
} from "@leitwerk-dev/protocol/http-contracts";
import type { ScheduleDateTime } from "../../components/launcher-schedule.js";

export function findQuickActionField(
	action: ProcessActionSummary | null,
): ProcessActionFieldDefinition | null {
	const fields = action?.form?.fields ?? [];
	const field = fields.length === 1 ? fields[0] : null;
	return field && (field.kind === "text" || field.kind === "textarea") ? field : null;
}

export function actionPresentation(action: ProcessActionSummary, editingSchedule: boolean) {
	if (editingSchedule || action.destructive || action.form?.fields.length) return "form";
	return action.supportsScheduling || action.supportsNextTurnModelOverride ? "split" : "immediate";
}

export interface ActionConfirmation {
	usedDefaults: boolean;
	warning?: string;
}

export function actionConfirmationTitle(confirmation: ActionConfirmation) {
	return confirmation.usedDefaults
		? "Action submitted with default settings."
		: "Action submitted with settings.";
}

export interface ActionSectionController {
	readonly actionConfirmation?: ActionConfirmation | null;
	readonly editingScheduledActionId?: string | null;
	readonly actionSubmissionMode?: "defaults" | "settings" | null;
	readonly actionSectionActions: readonly ProcessActionSummary[];
	readonly openActionModelPreview: ProcessActionModelPreview | null;
	readonly openActionModelPreviewLoading: boolean;
	readonly actionBusyId: string | null;
	readonly actionError: string | null;
	readonly selectedActionId: string | null;
	readonly openActionFormId: string | null;
	actionFieldDomId: (actionId: string, fieldId: string) => string;
	getActionFieldValue: (
		actionId: string,
		field: ProcessActionFieldDefinition,
	) => string | number | boolean;
	setActionFieldValue: (
		actionId: string,
		field: ProcessActionFieldDefinition,
		value: string | number | boolean,
	) => void;
	commitActionPreview: (actionId: string) => void;
	getActionModelOverrideValue: (actionId: string) => string;
	setActionModelOverrideValue: (actionId: string, value: string) => void;
	getActionScheduleMode: (actionId: string) => "now" | "once";
	setActionScheduleMode: (actionId: string, value: "now" | "once") => void;
	getActionScheduledAtLocalParts: (actionId: string) => ScheduleDateTime;
	setActionScheduledAtLocalParts: (actionId: string, value: ScheduleDateTime) => void;
	selectAction: (actionId: string) => void;
	expandActionForm: (actionId: string) => void;
	collapseActionForm: () => void;
	submitActionDecision: (
		action: ProcessActionSummary,
		mode?: "defaults" | "settings",
	) => Promise<void> | void;
}

export function awaitingModelPreview(
	controller: ActionSectionController,
	action: ProcessActionSummary,
): boolean {
	return Boolean(
		!controller.editingScheduledActionId &&
			controller.selectedActionId === action.id &&
			controller.getActionModelOverrideValue(action.id) &&
			controller.openActionModelPreviewLoading,
	);
}

export function requiredFieldErrors(
	action: ProcessActionSummary,
	valueFor: ActionSectionController["getActionFieldValue"],
): Record<string, string[]> {
	const errors: Record<string, string[]> = {};
	for (const field of action.form?.fields ?? []) {
		if (!field.required) continue;
		const value = valueFor(action.id, field);
		if (field.kind === "boolean") {
			if (value !== true) errors[field.id] = [`Select "${field.label}" to continue.`];
		} else if (String(value).trim() === "") {
			errors[field.id] = [`${field.label} is required.`];
		}
	}
	return errors;
}

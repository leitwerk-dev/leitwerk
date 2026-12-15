import type {
	FormDefinition,
	FormFieldDefinition,
	FormFieldOptionDefinition,
} from "./form-contract.js";

/** @public */
export interface LauncherCardMetadata {
	title?: string;
	description?: string;
}

/** @public */
export type LauncherFieldOptionDefinition = FormFieldOptionDefinition;
/** @public */
export type LauncherFieldDefinition = FormFieldDefinition & {
	/** Launcher checkbox presentation. The stored value and field label keep their original meaning. @internal */
	checkbox?: {
		label: string;
		checkedValue: boolean;
		checkedDescription: string;
		uncheckedDescription: string;
		/** Steps to omit from model overrides when this checkbox is clear. @internal */
		turnsWhenChecked?: readonly string[];
	};
};
/** @public */
export type LauncherSchemaDefinition = FormDefinition<LauncherFieldDefinition>;

/** @public */
export interface LauncherValidationError {
	/** @public */
	code: string;
	/** @public */
	message: string;
	/** @public */
	fieldId?: string;
}

/** Local configuration readiness only; never implies successful external access. @public */
export interface LauncherReadiness {
	/** `partial` is an overview state: some selections remain usable. @public */
	status: "ready" | "partial" | "blocked";
	/** Operator-safe text only. Never include credentials, URLs or raw exceptions. @public */
	issues: readonly LauncherReadinessIssue[];
}

/** @public */
export interface LauncherReadinessIssue {
	/** Stable machine-readable identifier. @public */
	code: string;
	/** Operator-safe explanation. @public */
	summary: string;
	/** Operator-safe corrective action. @public */
	remediation: string;
}

/** @internal */
export interface SkillOptionSummary {
	id: string;
	label: string;
	description: string | null;
}

/** @internal */
export interface SkillSelection {
	skillId: string;
	revisionId: string;
}

/** @internal */
export interface UiLauncherSummaryBase {
	id: string;
	processId: string;
	displayName: string;
	label: string;
	description: string;
	card: LauncherCardMetadata;
	launchConfigSchema: LauncherSchemaDefinition;
	/** Local configuration readiness across available selections. @internal */
	readiness?: LauncherReadiness;
	/** Safe summaries of currently available opt-in skills. @internal */
	skills?: readonly SkillOptionSummary[];
}

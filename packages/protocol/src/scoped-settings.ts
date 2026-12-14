import type {
	ResolvedSetting,
	SettingChoice,
	SettingMetadata,
	SettingsOverride,
	SettingsScopeOverview,
	SettingsSubject,
} from "@leitwerk-dev/domain";

export type {
	NamedSelection,
	SettingChoice,
	SettingMetadata,
	SettingsScopeOverview,
} from "@leitwerk-dev/domain";
export { settingSelectionValues } from "@leitwerk-dev/domain";

/** @internal */
export interface SettingFieldView extends SettingMetadata {
	/** @internal */
	owner: string;
	/** @internal */
	choices: readonly SettingChoice[];
	/** Dynamic options load separately from effective values. @internal */
	choicesDeferred?: boolean;
	/** @internal */
	effective: ResolvedSetting | null;
	/** @internal */
	inherited: ResolvedSetting | null;
	/** Includes reset revisions. @internal */
	override: SettingsOverride | null;
	/** @internal */
	error: string | null;
}

/** @internal */
export interface SettingsPreview {
	/** @internal */
	subject: SettingsSubject;
	/** @internal */
	fields: SettingFieldView[];
	/** Overrides remain visible while their extension or field is unavailable. @internal */
	inactive: SettingsOverride[];
}

/** @internal */
export interface SettingsScopesResponse {
	/** @internal */
	scopes: Array<{
		/** @internal */
		id: string;
		/** @internal */
		label: string;
		/** @internal */
		overview?: SettingsScopeOverview;
	}>;
	/** @internal */
	subjects: Array<
		SettingsSubject & {
			/** @internal */
			active: boolean;
			/** Has declared fields or retained inactive overrides to display. @internal */
			hasSettings: boolean;
		}
	>;
}

/** Compact, locally resolved summaries; remote choice discovery is never needed. @internal */
export interface SettingsOverviewResponse {
	/** @internal */
	items: Array<{
		/** @internal */ subjectId: string;
		/** Active overrides, excluding resets. @internal */ customized: string[];
		/** Present only when a field declares a repository mapping. @internal */ mapping?: SettingChoice[];
		/** Resolution failures stay separate from unmapped/default states. @internal */ errors: string[];
	}>;
}

import type { Actor } from "./domain-model.js";

/** One stable subject per named scope type. @public */
export type SettingsContext = Readonly<Record<string, string>>;

/** @public */
export interface SettingsSubject {
	id: string;
	/** @public */
	scopeType: string;
	/** @public */
	identity: string;
	/** @public */
	label: string;
	/** Lower scopes supplied by the owning integration, never matched by expression. @public */
	context: SettingsContext;
	schemaVersion: number;
	revision: number;
	createdAt: string;
	updatedAt: string;
	/** Discovery is attributed to the server system actor. @public */
	actor: Actor;
}

/** A reset retains its revision to prevent delete/recreate races. @internal */
export interface SettingsOverride {
	subjectId: string;
	key: string;
	value: unknown;
	mode: "replace";
	reset: boolean;
	schemaVersion: number;
	revision: number;
	createdAt: string;
	updatedAt: string;
	actor: Actor;
}

/** @public */
export interface SettingsSource {
	subjectId: string | null;
	scopeType: string;
	label: string;
	revision: number;
	schemaVersion: number;
	mode: "replace";
}

/** @public */
export interface ResolvedSetting<T = unknown> {
	key: string;
	value: T;
	sources: SettingsSource[];
}

/** Immutable, non-secret settings consumed by a prepared turn. @public */
export interface ScopedSettingsSnapshot {
	version: 1;
	purpose: string;
	context: SettingsContext;
	values: ResolvedSetting[];
	explanations: string[];
}

/** Serializable metadata shared by extension declarations and operator forms. @public */
export interface SettingMetadata {
	/** Namespaced, for example coding.planning_model. @public */
	key: string;
	/** Increment when stored values cease to satisfy the contract. @public */
	schemaVersion: number;
	/** Least to most specific, including instance where applicable. @public */
	scopes: readonly string[];
	/** @public */
	merge: "replace";
	/** @public */
	form: {
		/** @public */
		label: string;
		/** @public */
		description?: string;
		/** @public */
		group: string;
		/** @public */
		control:
			| "text"
			| "textarea"
			| "select"
			| "model"
			| "number"
			| "checkbox"
			| "multiselect"
			| "named-selection-list";
		/** Repository selection metadata for the scope overview. @public */
		overview?: "repository-mapping";
		/** Load multi-select choices only after the operator enters a query. @public */
		search?: {
			/** Minimum trimmed query length. @public */
			minimumLength: number;
			/** @public */
			placeholder?: string;
		};
	};
}

/** @public */
export interface SettingChoice {
	/** Server-supplied profile labels for model controls only. @internal */
	labels?: readonly string[];
	value: string;
	label: string;
	disabledReason?: string;
}

/** Optional collection presentation owned by the declaring integration. @public */
export interface SettingsScopeOverview {
	/** Singular item name, such as Component. @public */
	itemLabel: string;
	/** Plural item name, such as Components. @public */
	itemLabelPlural: string;
	/** Group labels separated from item names by labelSeparator. @public */
	parentLabel?: string;
	/** Delimiter in discovered subject labels, for example " / ". @public */
	labelSeparator?: string;
}

/** One named set of selections. IDs survive renames and reordering. @public */
export interface NamedSelection {
	/** @public */ id: string;
	/** @public */ name: string;
	/** @public */ values: string[];
}

/** Retained selections for both flat and named selection controls. @internal */
export function settingSelectionValues(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (!Array.isArray(value)) return [];
	return [
		...new Set(
			value.flatMap((entry) =>
				typeof entry === "string"
					? [entry]
					: entry && Array.isArray(entry.values)
						? entry.values.filter((v: unknown): v is string => typeof v === "string")
						: [],
			),
		),
	];
}

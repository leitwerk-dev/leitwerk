/** @public */
type FormFieldKind = "text" | "textarea" | "number" | "boolean" | "select";

/** @public */
export interface FormFieldOptionDefinition {
	/** @internal */
	value: string;
	/** @internal */
	label: string;
	/** @internal */
	description?: string;
	/** Values selected by this option when used as a launcher preset. @public */
	selectionValues?: readonly string[];
}

/** @internal */
export interface FormFieldPublishDefinition {
	/** Product name to publish. Defaults to the field id. @internal */
	product?: string;
}

/** @internal */
export interface FormFieldStateDefinition {
	/** Dot-separated path in process state to write the submitted field value to. @internal */
	path: string;
}

/** @public */
export interface FormFieldDefinition<TKind extends FormFieldKind = FormFieldKind> {
	/** @public */
	id: string;
	/** @public */
	label: string;
	/** @public */
	kind: TKind;
	/** @public */
	required?: boolean;
	/** @public */
	placeholder?: string;
	/** @public */
	description?: string;
	/** @internal */
	options?: readonly FormFieldOptionDefinition[];
	/** Select several values, serialized as newline-separated stable option IDs. @public */
	multiple?: boolean;
	/** Show a local search and selection count for a multiple select. @public */
	searchable?: boolean;
	/** Multiple-select field whose selected options supply selectionValues presets. @public */
	presetsFrom?: string;
	/** Clear this field when any of these launcher fields changes. @public */
	resetOn?: readonly string[];
	/** @internal */
	rememberRecentValues?: boolean;
	/** Publish this field as transition-scoped product/input data. @internal */
	publish?: true | FormFieldPublishDefinition;
	/** Persist this field value into process state. @internal */
	state?: FormFieldStateDefinition;
}

/** @public */
type ActionFormFieldKind = Exclude<FormFieldKind, "select">;
/** @public */
export type ActionFormFieldDefinition = Omit<
	FormFieldDefinition<ActionFormFieldKind>,
	"options" | "rememberRecentValues"
> & {
	/** Share this textual value across compatible action forms as their primary prompt. @internal */
	primaryPrompt?: true;
};

/** @public */
export interface FormDefinition<TField extends FormFieldDefinition = FormFieldDefinition> {
	/** @public */
	id: string;
	/** @public */
	title: string;
	/** @public */
	fields: readonly TField[];
	/** @public */
	submitLabel?: string;
}

/** @public */
export type ActionFormDefinition = FormDefinition<ActionFormFieldDefinition>;

/** Blank form controls omit the field. Only a supplied finite number can set it. @internal */
function parseFormNumber(value: unknown): { ok: true; value: number | undefined } | { ok: false } {
	if (value === undefined || (typeof value === "string" && value.trim() === "")) {
		return { ok: true, value: undefined };
	}
	const number = typeof value === "string" ? Number(value) : value;
	return typeof number === "number" && Number.isFinite(number)
		? { ok: true, value: number }
		: { ok: false };
}

/** Normalize only declared number fields. Incomplete drafts still supply the other fields. @internal */
export function normalizeFormNumbers(
	fields: readonly FormFieldDefinition[],
	input: Record<string, unknown>,
) {
	let values = input;
	const errors: Array<{ fieldId: string; code: string; message: string }> = [];
	for (const { id, kind, required } of fields) {
		if (kind !== "number") continue;
		const parsed = parseFormNumber(input[id]);
		if (!parsed.ok) {
			errors.push({
				fieldId: id,
				code: "invalid_number",
				message: `Field '${id}' must be a number`,
			});
			continue;
		}
		if (required && parsed.value === undefined)
			errors.push({ fieldId: id, code: "required", message: `Field '${id}' is required` });
		if (!Object.hasOwn(input, id) || (parsed.value !== undefined && parsed.value === input[id]))
			continue;
		if (values === input) values = { ...input };
		if (parsed.value === undefined) delete values[id];
		else values[id] = parsed.value;
	}
	return { input: values, errors };
}

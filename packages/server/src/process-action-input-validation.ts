import type { ProcessActionDefinition } from "@leitwerk-dev/process-sdk";
import { normalizeFormNumbers } from "@leitwerk-dev/protocol/form-contract";

function invalidInput(error: string) {
	return { ok: false, code: "invalid_action_input", error } as const;
}

/** @internal */
export function parseProcessActionInput(
	action: ProcessActionDefinition,
	input: Record<string, unknown>,
) {
	const fields = action.form?.fields ?? [];
	const parsed = normalizeFormNumbers(fields, input);
	if (parsed.errors.length) return invalidInput(parsed.errors[0].message);
	for (const { id, kind, required } of fields) {
		if (kind === "number") continue;
		const value = input[id];
		if (required) {
			if (kind === "boolean") {
				if (value !== true) return invalidInput(`Field '${id}' must be true`);
			} else if (value == null || String(value).trim() === "") {
				return invalidInput(`Field '${id}' is required`);
			}
		}
		if (value == null || value === "") continue;
		if (kind === "boolean" && typeof value !== "boolean")
			return invalidInput(`Field '${id}' must be a boolean`);
		if ((kind === "text" || kind === "textarea") && typeof value !== "string")
			return invalidInput(`Field '${id}' must be a string`);
	}
	return { ok: true, input: parsed.input } as const;
}

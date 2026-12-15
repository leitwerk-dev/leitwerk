import { expect, it, vi } from "vitest";
import { mountTest } from "../../test-support/mount.js";
import { flushUi } from "../../test-support/wait.js";
import RecoveryModelControl from "./RecoveryModelControl.svelte";

vi.mock("../../lib/api.js", () => ({
	fetchModelProviderOptions: async (_instance: string, profileId: string) => ({
		fields: [{ id: "account", label: "Account", defaultValue: profileId, choices: [] }],
	}),
}));

it("replaces an edited account when the operator switches providers with the options open", async () => {
	const options = vi.fn();
	const { target } = mountTest(RecoveryModelControl, {
		instanceId: "instance",
		modelProfiles: ["first", "second"].map((id) => ({
			id,
			label: id,
			description: id,
			availability: "available" as const,
		})),
		defaultModelProfileId: "first",
		disabled: false,
		selectId: "retry",
		onModelChange: vi.fn(),
		onProviderOptionsChange: options,
	});
	target.querySelector("summary")?.click();
	await vi.waitFor(() => expect(target.querySelector("input")?.value).toBe("first"));
	expect(options).toHaveBeenLastCalledWith(undefined);
	const input = target.querySelector("input");
	const select = target.querySelector("select");
	if (!input || !select) throw new Error("Missing retry controls");
	input.value = "edited";
	input.dispatchEvent(new Event("input", { bubbles: true }));
	expect(options).toHaveBeenLastCalledWith({ account: "edited" });
	select.value = "second";
	select.dispatchEvent(new Event("change", { bubbles: true }));
	await flushUi();
	expect(target.querySelector("input")?.value).toBe("second");
	expect(options).toHaveBeenLastCalledWith(undefined);
});

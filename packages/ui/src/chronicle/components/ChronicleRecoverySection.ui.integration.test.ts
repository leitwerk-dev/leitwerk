/// <reference types="svelte" />

import type { ProcessActionSummary } from "@leitwerk-dev/protocol/http-contracts";
import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ChronicleRecoverySection from "./ChronicleRecoverySection.svelte";

const mountedApps: Array<ReturnType<typeof mount>> = [];

function mountSection(
	props: Partial<Parameters<typeof mount<typeof ChronicleRecoverySection>>[1]["props"]> = {},
) {
	const target = document.createElement("div");
	document.body.append(target);
	const onContinue = vi.fn();
	const onRetry = vi.fn();
	const onAction = vi.fn();
	const app = mount(ChronicleRecoverySection, {
		target,
		props: {
			anchorId: "recovery",
			instanceId: "inst_1",
			isFocused: false,
			title: "Fix feedback failed",
			summary: "Rejected outcome",
			turnRecordId: "trn_1",
			canContinue: false,
			supportsModelOverride: false,
			onContinue,
			onRetry,
			onAction,
			...props,
		},
	});
	mountedApps.push(app);
	flushSync();
	return { target, onContinue, onRetry, onAction };
}

describe("ChronicleRecoverySection recoveryActions", () => {
	beforeEach(() => {
		document.body.innerHTML = "";
	});

	afterEach(() => {
		for (const app of mountedApps.splice(0)) unmount(app);
	});

	it("renders non-destructive recovery actions immediately and requires confirmation for destructive actions", () => {
		const resume: ProcessActionSummary = {
			id: "resume_waiting",
			label: "Resume waiting",
			description: "Return to watching the MR",
			preview: null,
			supportsScheduling: false,
			supportsNextTurnModelOverride: false,
		};
		const abort: ProcessActionSummary = {
			id: "abort_repair",
			label: "Abort repair",
			description: "Stop the repair permanently",
			destructive: true,
			preview: null,
			supportsScheduling: false,
			supportsNextTurnModelOverride: false,
		};
		const { target, onAction } = mountSection({ recoveryActions: [resume, abort] });
		const resumeBtn = target.querySelector<HTMLButtonElement>('[data-action="resume_waiting"]');
		const abortBtn = target.querySelector<HTMLButtonElement>('[data-action="abort_repair"]');
		expect(resumeBtn?.textContent?.trim()).toBe("Resume waiting");
		expect(resumeBtn?.title).toBe("Return to watching the MR");
		expect(resumeBtn?.classList.contains("is-destructive")).toBe(false);
		expect(abortBtn?.classList.contains("is-destructive")).toBe(true);

		// Non-destructive action submits immediately.
		resumeBtn?.click();
		expect(onAction).toHaveBeenCalledTimes(1);
		expect(onAction).toHaveBeenCalledWith(resume);

		// Destructive action enters inline confirmation without submitting.
		abortBtn?.click();
		flushSync();
		expect(onAction).toHaveBeenCalledTimes(1);
		const cancelBtn = target.querySelector<HTMLButtonElement>(
			'[data-action="abort_repair-cancel"]',
		);
		expect(cancelBtn).toBeTruthy();
		expect(target.textContent).toContain("Stop the repair permanently");

		// Canceling dismisses confirmation without submitting.
		cancelBtn?.click();
		flushSync();
		expect(onAction).toHaveBeenCalledTimes(1);
		expect(target.querySelector('[data-action="abort_repair-confirm"]')).toBeNull();

		// Confirming invokes onAction.
		target.querySelector<HTMLButtonElement>('[data-action="abort_repair"]')?.click();
		flushSync();
		const confirmBtn = target.querySelector<HTMLButtonElement>(
			'[data-action="abort_repair-confirm"]',
		);
		expect(confirmBtn?.textContent?.trim()).toBe("Confirm Abort repair");
		confirmBtn?.click();
		expect(onAction).toHaveBeenCalledTimes(2);
		expect(onAction).toHaveBeenLastCalledWith(abort);
	});

	it("disables controls while a recovery action is busy and shows actionError", () => {
		const resume: ProcessActionSummary = {
			id: "resume_waiting",
			label: "Resume waiting",
			description: null,
			preview: null,
			supportsScheduling: false,
			supportsNextTurnModelOverride: false,
		};
		const { target } = mountSection({
			recoveryActions: [resume],
			actionBusyId: "resume_waiting",
			actionError: "Failed to resume",
		});
		const resumeBtn = target.querySelector<HTMLButtonElement>('[data-action="resume_waiting"]');
		const retryBtn = target.querySelector<HTMLButtonElement>('[data-action="retry-failed-turn"]');
		expect(resumeBtn?.disabled).toBe(true);
		expect(resumeBtn?.textContent?.trim()).toBe("Resume waiting…");
		expect(retryBtn?.disabled).toBe(true);
		expect(target.querySelector('[role="alert"]')?.textContent).toBe("Failed to resume");
	});
});

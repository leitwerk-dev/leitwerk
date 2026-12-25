/// <reference types="svelte" />
import type { ProcessQuestionRequest } from "@leitwerk-dev/domain";
import { createTestQuestionRequest } from "@leitwerk-dev/test-support/fixtures";
import { createRawSnippet, tick } from "svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mountTest } from "../../test-support/mount.js";

const mockSubmitQuestionAnswers = vi.hoisted(() => vi.fn());

vi.mock("../../lib/api", () => ({ submitQuestionAnswers: mockSubmitQuestionAnswers }));

import ChronicleQuestionRequest from "./ChronicleQuestionRequest.svelte";

function questionRequest(overrides: Partial<ProcessQuestionRequest> = {}): ProcessQuestionRequest {
	return createTestQuestionRequest({
		id: "request-1",
		instanceId: "process-1",
		turnRecordId: "turn-1",
		...overrides,
	});
}

function mountSubject(request = questionRequest()) {
	return mountTest(ChronicleQuestionRequest, { request }).target;
}

beforeEach(() => {
	mockSubmitQuestionAnswers.mockReset();
	mockSubmitQuestionAnswers.mockImplementation(async () =>
		questionRequest({
			status: "answered",
			answers: ["Safe\nContext: Keep the change focused"],
			answeredAt: "2026-07-26T00:01:00.000Z",
		}),
	);
});

describe("ChronicleQuestionRequest", () => {
	it("keeps edits local until submission", async () => {
		const target = mountSubject();
		const option = target.querySelector("input") as HTMLInputElement;
		option.click();
		await tick();

		expect(option.checked).toBe(true);
		expect(mockSubmitQuestionAnswers).not.toHaveBeenCalled();
	});

	it("submits the complete local draft and renders the durable answer", async () => {
		const { target } = mountTest(ChronicleQuestionRequest, {
			request: questionRequest(),
			secondaryAction: createRawSnippet(() => ({ render: () => "<button>Stop turn</button>" })),
		});
		(target.querySelector("input") as HTMLInputElement).click();
		const contextDisclosure = target.querySelector(
			"details.context-disclosure",
		) as HTMLDetailsElement;
		contextDisclosure.open = true;
		await tick();
		const context = contextDisclosure.querySelector("textarea") as HTMLTextAreaElement;
		context.value = "Keep the change focused";
		context.dispatchEvent(new Event("input", { bubbles: true }));
		(target.querySelector("form") as HTMLFormElement).requestSubmit();
		await tick();
		await tick();

		expect(mockSubmitQuestionAnswers).toHaveBeenCalledWith({
			instanceId: "process-1",
			requestId: "request-1",
			draft: [
				{
					selectedOptionIds: ["question_1_option_1"],
					freeText: "",
					comment: "Keep the change focused",
				},
			],
		});
		expect(target.textContent).toContain("Safe");
		expect(target.textContent).toContain("Keep the change focused");
		expect(target.querySelector("form")).toBeNull();
		expect(target.querySelector("button")?.textContent).toBe("Stop turn");
	});

	it("reveals the custom-answer textarea for Other, clears preset single choice, and submits freeText", async () => {
		const target = mountSubject();
		const inputs = target.querySelectorAll<HTMLInputElement>("input[type='radio']");
		const presetOption = inputs[0];
		const otherOption = inputs[inputs.length - 1];

		expect(target.querySelector("textarea[aria-label='Write another answer']")).toBeNull();
		presetOption.click();
		await tick();
		expect(presetOption.checked).toBe(true);

		otherOption.click();
		await tick();
		await tick();

		expect(presetOption.checked).toBe(false);
		expect(otherOption.checked).toBe(true);

		const customAnswer = target.querySelector(
			"textarea[aria-label='Write another answer']",
		) as HTMLTextAreaElement;
		expect(customAnswer).toBeTruthy();
		customAnswer.value = "Use a staged rollout";
		customAnswer.dispatchEvent(new Event("input", { bubbles: true }));
		await tick();

		(target.querySelector("form") as HTMLFormElement).requestSubmit();
		await tick();
		await tick();

		expect(mockSubmitQuestionAnswers).toHaveBeenCalledWith({
			instanceId: "process-1",
			requestId: "request-1",
			draft: [
				{
					selectedOptionIds: [],
					freeText: "Use a staged rollout",
					comment: "",
				},
			],
		});
	});
});

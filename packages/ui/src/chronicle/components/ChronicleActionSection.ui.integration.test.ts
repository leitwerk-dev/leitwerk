/// <reference types="svelte" />

import type {
	ProcessActionModelPreview,
	ProcessActionSummary,
	ProcessModelConfigurationView,
	ProcessSelectedTurnSummary,
} from "@leitwerk-dev/protocol/http-contracts";
import { flushSync, mount, unmount } from "svelte";
import { SvelteMap } from "svelte/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionSectionController } from "../lib/action-bindings.js";
import ChronicleActionSection from "./ChronicleActionSection.svelte";

const mountedApps: Array<ReturnType<typeof mount>> = [];

function createAction(overrides: Partial<ProcessActionSummary> = {}): ProcessActionSummary {
	return {
		id: "request_revision",
		label: "Request revision",
		description: "Send the latest feedback back to the worker",
		preview: {
			kind: "turn",
			turnId: "draft_poem",
			turnKind: "llm",
			description: "Draft the next revision",
		},
		supportsScheduling: true,
		supportsNextTurnModelOverride: true,
		form: {
			id: "request_revision_form",
			title: "Request revision",
			fields: [{ id: "notes", label: "Notes", kind: "textarea", required: true }],
		},
		...overrides,
	};
}

function createModelConfiguration(
	overrides: Partial<ProcessModelConfigurationView> = {},
): ProcessModelConfigurationView {
	return {
		availableProfiles: [
			{
				id: "claude-sonnet-4",
				label: "claude-sonnet-4 — Claude Sonnet 4",
				description: "Balanced model",
				availability: "available",
			},
			{
				id: "gpt-5-mini",
				label: "gpt-5-mini — GPT-5 Mini",
				description: "Fast model",
				availability: "available",
			},
		],
		effectiveSelectedTurn: null,
		defaultModel: {
			processConfigModelProfileId: null,
			instanceModelProfileId: null,
			effectiveModelProfileId: null,
			source: "none",
		},
		turns: [],
		...overrides,
	};
}

function createModelPreview(
	overrides: Partial<ProcessActionModelPreview> = {},
): ProcessActionModelPreview {
	return {
		kind: "llm_turn",
		turnId: "draft_poem",
		description: "Draft the next revision",
		resolvedModel: {
			status: "resolved",
			modelProfileId: "claude-sonnet-4",
			source: "instance_default",
			error: null,
		},
		warmPromptCache: {
			previousModelProfileId: "claude-sonnet-4",
			compatibleModelProfileIds: ["claude-sonnet-4"],
			expiresAt: "2099-01-01T00:00:00.000Z",
		},
		...overrides,
	};
}

function mountSubject(
	input: {
		initialValue?: string;
		actionOverrides?: Partial<ProcessActionSummary>;
		actions?: ProcessActionSummary[];
		openActionFormId?: string | null;
		selectedActionId?: string | null;
		selectedModelOverrideValue?: string;
		modelConfiguration?: ProcessModelConfigurationView;
		modelPreview?: ProcessActionModelPreview | null;
		modelPreviewLoading?: boolean;
		selectedTurn?: ProcessSelectedTurnSummary;
		focusRunOptions?: boolean;
		editingSchedule?: boolean;
	} = {},
) {
	const values: Record<string, Record<string, string | number | boolean>> = {
		request_revision: {
			notes: input.initialValue ?? "",
		},
	};
	const reactive = new SvelteMap<string, unknown>([
		["modelPreview", input.modelPreview === undefined ? createModelPreview() : input.modelPreview],
		["modelPreviewLoading", input.modelPreviewLoading ?? false],
		["selectedModelOverrideValue", input.selectedModelOverrideValue ?? ""],
		[
			"openActionFormId",
			input.openActionFormId === undefined ? "request_revision" : input.openActionFormId,
		],
		[
			"selectedActionId",
			input.selectedActionId === undefined ? "request_revision" : input.selectedActionId,
		],
	]);
	const target = document.createElement("div");
	document.body.appendChild(target);
	const scheduledAtParts: Record<string, { date: string; hour: string; minute: string }> = {};
	const onRunAction = vi.fn();
	const onExpandActionForm = vi.fn((actionId: string) => {
		reactive.set("openActionFormId", actionId);
	});
	const actionList = input.selectedTurn?.readiness
		? []
		: (input.actions ?? [createAction(input.actionOverrides)]);
	const actionBindings: ActionSectionController = {
		actionSectionActions: actionList,
		get openActionModelPreview() {
			return reactive.get("modelPreview") as ProcessActionModelPreview | null;
		},
		get openActionModelPreviewLoading() {
			return reactive.get("modelPreviewLoading") as boolean;
		},
		actionBusyId: null,
		actionError: null,
		get selectedActionId() {
			return reactive.get("selectedActionId") as string | null;
		},
		get openActionFormId() {
			return reactive.get("openActionFormId") as string | null;
		},
		actionFieldDomId: (actionId: string, fieldId: string) => `${actionId}__${fieldId}`,
		getActionFieldValue: (actionId, field) => values[actionId]?.[field.id] ?? "",
		setActionFieldValue: (actionId, field, value) => {
			values[actionId] = {
				...(values[actionId] ?? {}),
				[field.id]: value,
			};
		},
		commitActionPreview: vi.fn(),
		getActionModelOverrideValue: () => reactive.get("selectedModelOverrideValue") as string,
		setActionModelOverrideValue: vi.fn((_actionId, value) => {
			reactive.set("selectedModelOverrideValue", value);
		}),
		editingScheduledActionId: input.editingSchedule ? "schedule-1" : null,
		getActionScheduleMode: () => (input.editingSchedule ? "once" : "now"),
		setActionScheduleMode: vi.fn(),
		getActionScheduledAtLocalParts: (actionId) =>
			scheduledAtParts[actionId] ?? { date: "", hour: "", minute: "" },
		setActionScheduledAtLocalParts: (actionId, value) => {
			scheduledAtParts[actionId] = {
				...(scheduledAtParts[actionId] ?? { date: "", hour: "", minute: "" }),
				...value,
			};
		},
		selectAction: vi.fn((actionId) => {
			reactive.set("selectedActionId", actionId);
		}),
		expandActionForm: onExpandActionForm,
		collapseActionForm: vi.fn(() => {
			reactive.set("openActionFormId", null);
		}),
		submitActionDecision: onRunAction,
	};
	const app = mount(ChronicleActionSection, {
		target,
		props: {
			anchorId: "action-anchor",
			isFocused: true,
			actionSectionController: actionBindings,
			externalTriggers: [],
			externalTriggerSignals: [],
			selectedTurn: input.selectedTurn ?? null,
			modelConfiguration: input.modelConfiguration ?? createModelConfiguration(),
			focusRunOptions: input.focusRunOptions,
		},
		context: new Map(),
	});
	mountedApps.push(app);
	return {
		app,
		target,
		onRunAction,
		onExpandActionForm,
		values,
		setModelPreview: (next: ProcessActionModelPreview | null) => {
			reactive.set("modelPreview", next);
			flushSync();
		},
		setModelPreviewLoading: (loading: boolean) => {
			reactive.set("modelPreviewLoading", loading);
			flushSync();
		},
		setOpenActionFormId: (actionId: string | null) => {
			reactive.set("openActionFormId", actionId);
			flushSync();
		},
	};
}

const originalScrollIntoView = Object.getOwnPropertyDescriptor(
	HTMLElement.prototype,
	"scrollIntoView",
);

beforeEach(() => {
	Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
		configurable: true,
		value: vi.fn(),
	});
});

afterEach(async () => {
	for (const app of mountedApps.splice(0)) await unmount(app);
	if (originalScrollIntoView)
		Object.defineProperty(HTMLElement.prototype, "scrollIntoView", originalScrollIntoView);
	else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
	document.body.innerHTML = "";
});

describe("ChronicleActionSection", () => {
	it("shows startup remediation and the automatic check time without a retry action", async () => {
		const message =
			"Startup blocked: APP-123 has no repository mapping for Client. Configure it in Settings. Startup will resume automatically.";
		const { target, onRunAction } = mountSubject({
			selectedTurn: {
				turnId: "generate_plan",
				kind: "llm",
				description: "Plan",
				commentary: null,
				externalTriggers: [],
				readiness: { message, nextCheckAt: "2099-01-01T00:00:00.000Z" },
			},
		});
		await vi.waitFor(() => expect(target.textContent).toContain(message));
		expect(target.textContent).toContain("Next check:");
		expect(target.querySelector("[data-action-id]")).toBeNull();
		expect(onRunAction).not.toHaveBeenCalled();
	});
	it("expands the exact inline action through the canonical transition", async () => {
		const { target, onExpandActionForm } = mountSubject();

		target.querySelector<HTMLButtonElement>('[data-action-id="request_revision"]')?.click();

		expect(onExpandActionForm).toHaveBeenCalledWith("request_revision");
	});

	it("hides the model override selector unless the action can select an llm turn", async () => {
		const { target } = mountSubject({
			actionOverrides: {
				preview: {
					kind: "terminal",
					turnId: null,
					turnKind: null,
					description: "Complete process",
				},
				supportsNextTurnModelOverride: false,
			},
			modelPreview: null,
		});

		expect(target.querySelector('select[id$="__next-turn-model-profile"]')).toBeNull();
	});

	it("hides the override and submits when the preview is not applicable", async () => {
		const { target, onRunAction } = mountSubject({
			initialValue: "Please tighten the rollout summary.",
			selectedModelOverrideValue: "gpt-5-mini",
			modelPreview: {
				kind: "not_applicable",
				turnId: null,
				description: null,
			},
		});

		await Promise.resolve();
		await Promise.resolve();

		expect(target.querySelector('select[id$="__next-turn-model-profile"]')).toBeNull();
		(target.querySelector('button[type="submit"]') as HTMLButtonElement | null)?.click();
		await Promise.resolve();
		await Promise.resolve();

		expect(onRunAction).toHaveBeenCalledWith(
			expect.objectContaining({ supportsNextTurnModelOverride: true }),
		);
	});

	it("shows the resolved model helper for the blank option", async () => {
		const { target } = mountSubject();

		await Promise.resolve();
		await Promise.resolve();

		const select = target.querySelector<HTMLSelectElement>(
			'select[id$="__next-turn-model-profile"]',
		);
		const helper = target.querySelector<HTMLElement>('[data-section="action-model-helper"]');
		expect(select?.options[0]?.textContent).toContain("claude-sonnet-4");
		expect(helper?.textContent).toContain("claude-sonnet-4");
		expect(helper?.dataset.tone).toBe("muted");
	});

	it("shows a warning for cache-sensitive model switches", async () => {
		const { target } = mountSubject({ selectedModelOverrideValue: "gpt-5-mini" });

		await Promise.resolve();
		await Promise.resolve();

		const helper = target.querySelector('[data-section="action-model-helper"]');
		expect(helper?.textContent).toContain("gpt-5-mini");
		expect(helper?.textContent).not.toContain("claude-sonnet-4");
		expect(target.querySelector('[data-section="action-model-switch-warning"]')).toBeTruthy();
	});

	it("suppresses the warning for explicit same-model picks and root-start turns", async () => {
		const sameModel = mountSubject({ selectedModelOverrideValue: "claude-sonnet-4" });
		const rootStart = mountSubject({
			selectedModelOverrideValue: "gpt-5-mini",
			modelPreview: createModelPreview({ warmPromptCache: undefined }),
		});

		await Promise.resolve();
		await Promise.resolve();

		expect(
			sameModel.target.querySelector('[data-section="action-model-switch-warning"]'),
		).toBeNull();
		expect(
			rootStart.target.querySelector('[data-section="action-model-switch-warning"]'),
		).toBeNull();
	});

	it("shows inline model-resolution errors", async () => {
		const { target } = mountSubject({
			modelPreview: createModelPreview({
				resolvedModel: {
					status: "error",
					modelProfileId: null,
					source: null,
					error: "resolver exploded",
				},
			}),
		});

		await Promise.resolve();
		await Promise.resolve();

		const helper = target.querySelector<HTMLElement>('[data-section="action-model-helper"]');
		expect(helper?.dataset.tone).toBe("error");
		expect(helper?.textContent).toContain("resolver exploded");
	});

	it("shows a loading note when the preview is still refreshing", async () => {
		const { target } = mountSubject({
			modelPreview: null,
			modelPreviewLoading: true,
		});

		await Promise.resolve();
		await Promise.resolve();

		expect(target.querySelector('[data-section="action-model-loading"]')).toBeTruthy();
	});

	it("focuses inline options for a fieldless schedule", async () => {
		const inline = mountSubject({
			actionOverrides: { form: undefined },
			editingSchedule: true,
			focusRunOptions: true,
		});
		await vi.waitFor(() =>
			expect(document.activeElement).toBe(inline.target.querySelector("select")),
		);
	});

	it("renders form fields before collapsed run options and opens them when triggered or overridden", async () => {
		const defaultMount = mountSubject();
		await Promise.resolve();
		await Promise.resolve();

		const notesField = defaultMount.target.querySelector<HTMLElement>("#request_revision__notes");
		const runOptions = defaultMount.target.querySelector<HTMLDetailsElement>(
			'details[data-section="action-run-options"]',
		);

		expect(notesField).toBeTruthy();
		expect(runOptions).toBeTruthy();
		if (notesField && runOptions) {
			expect(
				notesField.compareDocumentPosition(runOptions) & Node.DOCUMENT_POSITION_FOLLOWING,
			).toBeTruthy();
		}
		expect(runOptions?.open).toBe(false);
		expect(runOptions?.querySelector("summary")?.textContent).toContain("Default model");
		expect(runOptions?.querySelector("summary")?.textContent).toContain("Run now");

		const optionsMount = mountSubject({ focusRunOptions: true });
		await vi.waitFor(() =>
			expect(document.activeElement).toBe(optionsMount.target.querySelector("select")),
		);
		expect(
			optionsMount.target.querySelector<HTMLDetailsElement>(
				'details[data-section="action-run-options"]',
			)?.open,
		).toBe(true);

		const overrideMount = mountSubject({ selectedModelOverrideValue: "gpt-5-mini" });
		await Promise.resolve();
		await Promise.resolve();
		expect(
			overrideMount.target.querySelector<HTMLDetailsElement>(
				'details[data-section="action-run-options"]',
			)?.open,
		).toBe(true);
	});

	it("falls back to the action field when focusRunOptions is true and no run controls exist", async () => {
		const { target } = mountSubject({
			actionOverrides: {
				supportsScheduling: false,
				supportsNextTurnModelOverride: true,
			},
			modelPreview: {
				kind: "not_applicable",
				turnId: null,
				description: null,
			},
			focusRunOptions: true,
		});

		await vi.waitFor(() =>
			expect(document.activeElement).toBe(target.querySelector("#request_revision__notes")),
		);
	});

	it("focuses the first enabled run-option control for a split action only when focusRunOptions is true", async () => {
		const splitMount = mountSubject({
			actionOverrides: {
				form: undefined,
				supportsScheduling: true,
				supportsNextTurnModelOverride: true,
			},
			focusRunOptions: true,
		});

		await vi.waitFor(() =>
			expect(document.activeElement).toBe(
				splitMount.target.querySelector('select[id$="__next-turn-model-profile"]'),
			),
		);

		const inlineToggleMount = mountSubject({
			actionOverrides: {
				form: undefined,
				supportsScheduling: true,
				supportsNextTurnModelOverride: true,
			},
			openActionFormId: null,
			focusRunOptions: false,
		});
		const toggleButton = inlineToggleMount.target.querySelector<HTMLButtonElement>(
			'button[aria-controls="request_revision__action-options"]',
		);
		expect(toggleButton).toBeTruthy();
		toggleButton?.focus();
		toggleButton?.click();
		flushSync();
		await Promise.resolve();
		await Promise.resolve();
		expect(document.activeElement).toBe(toggleButton);
	});

	it("omits aria-pressed on immediate action buttons while toggling it on form-opening buttons", async () => {
		const immediateAction = createAction({
			id: "approve",
			label: "Approve",
			form: undefined,
			supportsScheduling: false,
			supportsNextTurnModelOverride: false,
		});
		const formAction = createAction({
			id: "request_revision",
			label: "Request revision",
		});
		const { target, setOpenActionFormId } = mountSubject({
			actions: [immediateAction, formAction],
			openActionFormId: null,
			selectedActionId: null,
		});

		const immediateButton = target.querySelector<HTMLButtonElement>('[data-action-id="approve"]');
		const formButton = target.querySelector<HTMLButtonElement>(
			'[data-action-id="request_revision"]',
		);
		expect(immediateButton?.hasAttribute("aria-pressed")).toBe(false);
		expect(formButton?.getAttribute("aria-pressed")).toBe("false");

		setOpenActionFormId("request_revision");
		expect(immediateButton?.hasAttribute("aria-pressed")).toBe(false);
		expect(formButton?.getAttribute("aria-pressed")).toBe("true");
	});

	it("keeps Run options collapsed after manual collapse across reactive preview updates when shouldAutoOpen stays true", async () => {
		const { target, setModelPreview, setModelPreviewLoading } = mountSubject({
			selectedModelOverrideValue: "gpt-5-mini",
		});

		await Promise.resolve();
		await Promise.resolve();

		const disclosure = target.querySelector<HTMLDetailsElement>(
			'details[data-section="action-run-options"]',
		);
		expect(disclosure?.open).toBe(true);
		if (!disclosure) {
			throw new Error("Expected action-run-options disclosure");
		}
		disclosure.open = false;
		disclosure.dispatchEvent(new Event("toggle"));
		flushSync();
		expect(disclosure.open).toBe(false);

		setModelPreviewLoading(true);
		setModelPreview(
			createModelPreview({
				description: "Updated preview description",
			}),
		);
		setModelPreviewLoading(false);
		await Promise.resolve();
		await Promise.resolve();

		expect(disclosure.open).toBe(false);
	});
});

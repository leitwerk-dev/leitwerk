import path from "node:path";
import coding, { createRepositoryChangeProcess } from "@leitwerk-dev/coding";
import {
	createRepositoryChangeParamsCodec,
	normalizeRepositoryChangeParamsInput,
	type RepositoryChangeLaunchParams,
} from "@leitwerk-dev/coding/repository-change-launch";
import { buildExtensionCatalogFromModules } from "@leitwerk-dev/extension-runtime/testing";
import { automaticTurn, createEmptyStructuralProcessState } from "@leitwerk-dev/process-sdk";
import {
	createDurableWsFrame,
	createEphemeralWsFrame,
	WS_PRIMARY_PATH_TYPES,
} from "@leitwerk-dev/protocol";
import type { AppContext } from "@leitwerk-dev/server";
import showcaseProcesses from "@leitwerk-dev/showcase-processes";
import { fixtureModelProviders, postImmediateLaunch } from "@leitwerk-dev/test-support";
import { createTestQuestion } from "@leitwerk-dev/test-support/fixtures";
import type { Locator, Page } from "@playwright/test";
import { createAcceptedLlmTurn as createFixtureAcceptedLlmTurn } from "../helpers/accepted-llm-turn.ts";
import { expect, getScrollMetrics, test, waitForScrollToSettle } from "./fixtures.js";
import { fixtureModelProfile } from "./showcase-model-fixture.js";

let ctx: AppContext | null = null;
let reviewResponse: Promise<void> | undefined;

const browserRepositoryChangeProcessId = "browser_repository_change_process";
const browserPublicationTurnId = "browser_publish";
const browserRepositoryChangeProcess = createRepositoryChangeProcess<RepositoryChangeLaunchParams>({
	processId: browserRepositoryChangeProcessId,
	displayName: "Browser Repository Change",
	paramsCodec: createRepositoryChangeParamsCodec({
		normalize: (value) => normalizeRepositoryChangeParamsInput(value, "Browser Repository Change"),
	}),
	publication: {
		entryTurnId: browserPublicationTurnId,
		turns: {
			[browserPublicationTurnId]: automaticTurn({
				description: "Publish browser fixture",
				run: () => ({ outcome: "published" }),
				outcomes: { published: { description: "Published", parameters: {}, complete: true } },
			}),
		},
	},
}).process;

test.use({
	browserServerOptions: {
		tempPrefix: "leitwerk-chronicle-scroll-browser-",
		configure: (config, root) => {
			config.storage.process_workspaces_dir = path.join(root, "workspaces");
			config.storage.tree_files_dir = path.join(root, "trees");
			config.pi.agent_dir = path.join(root, "pi");
			config.workers.runner = "local";
			config.extension_loading.sources = ["./extensions/showcase-processes"];
			config.pi.default_model_profile = fixtureModelProfile.id;
			config.pi.model_profiles = [fixtureModelProfile];
			config.process_configs = {
				poem_creator_process: { default_model_profile: fixtureModelProfile.id },
			};
		},
		createExtensionCatalog: () =>
			buildExtensionCatalogFromModules([
				coding,
				{
					...showcaseProcesses,
					modelProviders: fixtureModelProviders({
						id: fixtureModelProfile.provider,
						modelId: fixtureModelProfile.model_id,
						piProvider: "openai",
					}),
				},
				{
					manifest: { id: "browser-repository-change", version: "1.0.0", requires: ["coding"] },
					setupCatalog(api) {
						api.registerProcess(browserRepositoryChangeProcess);
					},
				},
			]),
		useInProcessWorker: true,
		toolCallScriptResolver: async ({ tools }) => {
			if (
				tools.every((tool) => tool.name === "upload_result_images" || tool.name === "abort_turn")
			) {
				return {
					calls: [],
					textChunks: ["# A garden poem\n\nThe garden wakes beneath the sun."],
				};
			}
			if (!reviewResponse || !tools.some((tool) => tool.name === "no_issues")) {
				throw new Error(
					`Unexpected browser fixture model call: ${tools.map((tool) => tool.name).join(", ")}`,
				);
			}
			await reviewResponse;
			return {
				toolName: "no_issues",
				args: { summary: "The poem is ready.", review: "The poem is ready." },
			};
		},
		extensionLoadingStartDir: process.cwd(),
	},
});

test.beforeAll(async ({ leitwerk }) => {
	ctx = leitwerk.ctx;
});

function buildLongReasoningText(lineCount: number): string {
	return Array.from({ length: lineCount }, (_, index) => `Thought line ${index + 1}`).join("\n");
}

function createAcceptedLlmTurn(input: Parameters<typeof createFixtureAcceptedLlmTurn>[1]) {
	return createFixtureAcceptedLlmTurn(ctx, input, "browser-fixture-digest");
}

function createPoemHistory(instanceId: string, ageOffsetMinutes = 0) {
	const turnCount = 10;
	for (let i = 0; i < turnCount; i++) {
		createAcceptedLlmTurn({
			id: `trn_history_${instanceId}_${i}`,
			instanceId,
			turnId: "draft_poem",
			turnType: "llm",
			status: "succeeded",
			turnResultMarkdown:
				`# Poem Draft ${i + 1}\n\nThis is a detailed poem draft for iteration ${i + 1}.\n\n`.repeat(
					5,
				) + "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(20),
			startedAt: new Date(Date.now() - (turnCount - i + ageOffsetMinutes) * 60000).toISOString(),
			endedAt: new Date(
				Date.now() - (turnCount - i + ageOffsetMinutes) * 60000 + 30000,
			).toISOString(),
		});
	}
}

function createActivePoemProcess(
	externalId: string,
	historyAgeMinutes = 0,
	startedAt = new Date().toISOString(),
) {
	if (!ctx) throw new Error("Server context not initialized");
	const process = ctx.deps.processes.create({
		processId: "poem_creator_process",
		selectedTurnId: "draft_poem",
		lifecycleStatus: "active",
		externalId,
	});
	createPoemHistory(process.id, historyAgeMinutes);
	const runningTurnId = `trn_running_${process.id}`;
	createAcceptedLlmTurn({
		id: runningTurnId,
		instanceId: process.id,
		turnId: "draft_poem",
		turnType: "llm",
		status: "running",
		turnResultMarkdown: null,
		startedAt,
		endedAt: null,
	});
	return { process, runningTurnId };
}

function markAcceptedLlmTurnExited(turnRecordId: string, exitedAt: string) {
	if (!ctx) throw new Error("Server context not initialized");
	const turnRecord = ctx.deps.turnRecords.getById(turnRecordId);
	if (!turnRecord?.acceptedWorkerLeaseId) {
		throw new Error(`Accepted fixture turn ${turnRecordId} has no worker lease`);
	}
	ctx.deps.leases.update(turnRecord.acceptedWorkerLeaseId, {
		state: "exited",
		exitedAt,
	});
}

function completePoemTurn(instanceId: string, runningTurnId: string) {
	if (!ctx) throw new Error("Server context not initialized");
	const completedAt = new Date().toISOString();
	ctx.deps.turnRecords.update(runningTurnId, {
		status: "succeeded",
		endedAt: completedAt,
		turnResultMarkdown: "# Final Draft\n\nThe poem is complete.",
	});
	markAcceptedLlmTurnExited(runningTurnId, completedAt);
	const process = ctx.deps.processes.update(instanceId, {
		selectedTurnId: "poem_review",
		lifecycleStatus: "waiting",
		currentExecution: null,
	});
	ctx.broadcaster.broadcast(
		createDurableWsFrame({
			type: "process.updated",
			payload: {
				process,
				changedFields: ["selectedTurnId", "lifecycleStatus", "currentExecution"],
			},
			instanceId,
		}),
	);
}

function createReasoningLiveProcess(
	label: string,
	initialThinking = `${buildLongReasoningText(220)}\n`,
) {
	if (!ctx) {
		throw new Error("Server context not initialized");
	}

	const startedAt = new Date(Date.now() - 60_000).toISOString();
	const { process, runningTurnId } = createActivePoemProcess(label, 5, startedAt);
	ctx.deps.events.create({
		instanceId: process.id,
		eventType: "pi.stream.delta",
		data: {
			turnRecordId: runningTurnId,
			turnId: "turn-reasoning",
			streamType: "thinking",
			text: initialThinking,
			timestamp: startedAt,
		},
	});

	return { process, runningTurnId };
}

function buildLargeRailMarkdown(label: string, sectionCount = 36): string {
	return [
		`# ${label}`,
		"",
		...Array.from({ length: sectionCount }, (_, index) => [
			`## ${label} section ${index + 1}`,
			"This intentionally long chronicle result gives the rail-click target enough surrounding content to reveal whether the selected turn is aligned near the top or left in the lower third of the viewport. ".repeat(
				4,
			),
			"",
		]).flat(),
	].join("\n");
}

function buildLargePlanMarkdown() {
	const sections = Array.from({ length: 6 }, (_, index) => ({
		title: `Plan section ${index + 1}`,
		body: "Preserve workspace inspection and review context while simplifying the outcome renderer. ".repeat(
			2,
		),
	}));

	return [
		"# Candidate implementation plan: local repo outcome simplification",
		"",
		...Array.from({ length: 3 }, (_, pass) =>
			sections.flatMap((section, index) => [
				`## ${section.title}${pass > 0 ? ` · Pass ${pass + 1}` : ""}`,
				section.body,
				"",
				`### Detail ${pass * sections.length + index + 1}`,
				`${section.body}\n\n${section.body}\n\n${section.body}\n\n${section.body}`,
				"",
			]),
		).flat(),
		"## Acceptance criteria",
		Array.from(
			{ length: 42 },
			(_, index) =>
				`- Criterion ${index + 1}: ${sections[index % sections.length]?.body ?? "Workspace review remains predictable."}`,
		).join("\n"),
	].join("\n");
}

function createRepositoryChangePlanThenImplementReasoningProcess(
	label: string,
	waitingForApproval = false,
) {
	if (!ctx) {
		throw new Error("Server context not initialized");
	}

	const process = ctx.deps.processes.create({
		processId: browserRepositoryChangeProcessId,
		selectedTurnId: waitingForApproval ? "plan_decision" : "implement",
		lifecycleStatus: waitingForApproval ? "waiting" : "active",
		externalId: label,
		title: waitingForApproval
			? "Simplify the outcome renderer"
			: "Desktop scroll repro · repository change",
		stateJson: JSON.stringify(createEmptyStructuralProcessState()),
		paramsJson: JSON.stringify({
			repoLocator: "/tmp/leitwerk",
			baseBranch: "main",
			workBranch: "preview-deployment",
			prompt: "Reproduce the long plan + live implement reasoning desktop scroll issue.",
		}),
	});

	const plan = {
		turnRecordId: `trn_generate_plan_${process.id}`,
		entryId: `leaf_generate_plan_${process.id}`,
	};
	createAcceptedLlmTurn({
		id: plan.turnRecordId,
		resultPiEntryId: plan.entryId,
		instanceId: process.id,
		turnId: "generate_plan",
		turnType: "llm",
		status: "succeeded",
		turnResultMarkdown: buildLargePlanMarkdown(),
		startedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
		endedAt: new Date(Date.now() - 19 * 60_000).toISOString(),
	});

	ctx.deps.leafOutcomeSnapshots.create({
		instanceId: process.id,
		leafEntryId: plan.entryId,
		turnRecordId: plan.turnRecordId,
		rendererId: null,
		schemaVersion: null,
		props: null,
		fallbackMarkdown: buildLargePlanMarkdown(),
		status: "ready",
		warningCode: null,
		warningMessage: null,
		anchoredAt: new Date(Date.now() - 19 * 60_000).toISOString(),
	});

	const runningTurnId = `trn_implement_running_${process.id}`;
	if (waitingForApproval) {
		const state = createEmptyStructuralProcessState();
		ctx.deps.processes.update(process.id, {
			stateJson: JSON.stringify({
				...state,
				semanticEntryRefs: { ...state.semanticEntryRefs, plan, currentPrimaryPathLeaf: plan },
			}),
		});
		return { process, runningTurnId };
	}

	ctx.deps.turnRecords.create({
		id: `trn_plan_decision_${process.id}`,
		instanceId: process.id,
		turnId: "plan_decision",
		turnType: "human",
		status: "succeeded",
		pathType: "primary",
		forkPiEntryId: null,
		resultPiEntryId: null,
		turnResultMarkdown: null,
		errorSummary: null,
		startedAt: new Date(Date.now() - 18 * 60_000).toISOString(),
		endedAt: new Date(Date.now() - 18 * 60_000).toISOString(),
	});

	const startedAt = new Date(Date.now() - 60_000).toISOString();
	createAcceptedLlmTurn({
		id: runningTurnId,
		instanceId: process.id,
		turnId: "implement",
		turnType: "llm",
		status: "running",
		turnResultMarkdown: null,
		startedAt,
		endedAt: null,
	});
	ctx.deps.events.create({
		instanceId: process.id,
		eventType: "pi.stream.delta",
		data: {
			turnRecordId: runningTurnId,
			turnId: "turn-implement",
			streamType: "thinking",
			text: "Start implementing the approved outcome simplification flow.\n",
			timestamp: startedAt,
		},
	});

	return { process, runningTurnId };
}

function createWaitingPoemProcess(label: string, withReviewState = true) {
	if (!ctx) throw new Error("Server context not initialized");
	return ctx.deps.processes.create({
		processId: "poem_creator_process",
		selectedTurnId: "poem_review",
		lifecycleStatus: "waiting",
		externalId: label,
		...(withReviewState
			? {
					stateJson: JSON.stringify({
						...createEmptyStructuralProcessState(),
						latestReviewMarkdown: null,
						latestReviewSummary: null,
						latestReviewOutcome: null,
					}),
				}
			: {}),
	});
}

function createRailTurn(
	instanceId: string,
	id: string,
	startedAt: number,
	turnResultMarkdown: string | null = null,
) {
	createAcceptedLlmTurn({
		id,
		instanceId,
		turnId: "draft_poem",
		turnType: "llm",
		status: "succeeded",
		turnResultMarkdown,
		startedAt: new Date(startedAt).toISOString(),
		endedAt: new Date(startedAt + 30_000).toISOString(),
	});
}

function createRailSecondTurnNearTopProcess(label: string) {
	const process = createWaitingPoemProcess(label);
	const firstTurnRecordId = `trn_second_click_first_${process.id}`;
	const secondTurnRecordId = `trn_second_click_target_${process.id}`;
	const fillerTurnRecordId = `trn_second_click_filler_${process.id}`;
	const baseTime = Date.now() - 10 * 60_000;
	for (const [index, turnRecordId] of [
		firstTurnRecordId,
		secondTurnRecordId,
		fillerTurnRecordId,
	].entries()) {
		createRailTurn(
			process.id,
			turnRecordId,
			baseTime + index * 60_000,
			turnRecordId === fillerTurnRecordId
				? buildLargeRailMarkdown("Trailing filler result", 28)
				: null,
		);
	}

	return { process, firstTurnRecordId, secondTurnRecordId };
}

function createRailDeepShortTurnProcess(label: string) {
	if (!ctx) throw new Error("Server context not initialized");
	const process = createWaitingPoemProcess(label);

	const firstTurnRecordId = `trn_deep_click_first_${process.id}`;
	const secondTurnRecordId = `trn_deep_click_target_${process.id}`;
	const trailingTurnRecordId = `trn_deep_click_trailing_${process.id}`;
	const baseTime = Date.now() - 20 * 60_000;

	createRailTurn(process.id, firstTurnRecordId, baseTime);
	ctx.deps.leafOutcomeSnapshots.create({
		instanceId: process.id,
		leafEntryId: `leaf_deep_click_first_${process.id}`,
		turnRecordId: firstTurnRecordId,
		rendererId: null,
		schemaVersion: 1,
		props: null,
		fallbackMarkdown: buildLargeRailMarkdown("Large saved result before target", 48),
		status: "ready",
		warningCode: null,
		warningMessage: null,
		anchoredAt: new Date(baseTime + 45_000).toISOString(),
	});
	createRailTurn(process.id, secondTurnRecordId, baseTime + 60_000);
	createRailTurn(
		process.id,
		trailingTurnRecordId,
		baseTime + 120_000,
		buildLargeRailMarkdown("Trailing result after target", 24),
	);

	return { process, secondTurnRecordId };
}

function createPoemReviewWaitingProcess(label: string) {
	const process = createWaitingPoemProcess(label);

	createPoemHistory(process.id, 5);

	return { process };
}

function emitThinkingDelta(instanceId: string, runningTurnId: string, text: string) {
	if (!ctx) {
		throw new Error("Server context not initialized");
	}
	const data = {
		turnRecordId: runningTurnId,
		streamType: "thinking",
		text,
		timestamp: new Date().toISOString(),
	};
	const event = ctx.deps.events.create({ instanceId, eventType: "pi.stream.delta", data });
	ctx.broadcaster.broadcast(
		createEphemeralWsFrame({
			type: "pi.stream.delta",
			instanceId,
			eventSequence: event.eventSequence,
			payload: data,
		}),
	);
	const summary = ctx.deps.turnSummaries.get(runningTurnId);
	if (!summary) throw new Error("Expected persisted live summary");
	ctx.broadcaster.broadcast(
		createEphemeralWsFrame({
			type: WS_PRIMARY_PATH_TYPES.SUMMARY_UPDATED,
			instanceId,
			eventSequence: event.eventSequence,
			payload: { turnRecordId: runningTurnId, summary },
		}),
	);
}

for (const width of [320, 390, 1280]) {
	test(`keeps operator action labels readable within cards at ${width}px`, async ({ page }) => {
		if (!ctx) throw new Error("Server context not initialized");
		await page.setViewportSize({ width, height: 900 });
		const process = createWaitingPoemProcess(`Action labels ${width}`);
		for (const actionLabel of ["RequestRevision".repeat(20), "Request revision"]) {
			const record = ctx.deps.turnRecords.create({
				instanceId: process.id,
				turnId: "poem_review",
				turnType: "human",
				status: "succeeded",
				startedAt: new Date(Date.now() - 60_000).toISOString(),
				endedAt: new Date(Date.now() - 30_000).toISOString(),
			});
			ctx.deps.turnAnnotations.create({
				instanceId: process.id,
				annotationType: "acceptance_state",
				references: [{ kind: "turn_record", turnRecordId: record.id }],
				payload: { actionLabel, description: actionLabel },
			});
			await page.goto(`/processes/${process.id}`);
			const card = page.locator(
				`[data-section="chronicle-turn"][data-turn-record-id="${record.id}"]`,
			);
			const decision = card.locator('[data-section="operator-decision"]');
			const action = decision.locator(".decision-action");
			await expect(card.getByRole("heading", { name: "Review", exact: true })).toBeVisible();
			await expect(action).toBeVisible();
			await expect(decision).toHaveText(actionLabel);
			await expect(decision.locator(".decision-fields")).toHaveCount(0);
			const layout = await action.evaluate((element) => {
				const range = document.createRange();
				range.selectNodeContents(element);
				const bounds = element.getBoundingClientRect();
				const rects = Array.from(range.getClientRects());
				return {
					lines: new Set(rects.map((rect) => rect.top)).size,
					textFits: rects.every(
						(rect) => rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1,
					),
				};
			});
			expect(layout.textFits).toBe(true);
			if (actionLabel === "Request revision") expect(layout.lines).toBe(1);
			else expect(layout.lines).toBeGreaterThan(1);
			expect(await card.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(
				true,
			);
		}
	});
}

for (const viewport of [
	{ width: 1280, height: 900 },
	{ width: 390, height: 844 },
]) {
	test(`lazy reasoning keeps four wrapped lines and independent controls at ${viewport.width}px`, async ({
		page,
	}) => {
		await page.setViewportSize(viewport);
		const { process, runningTurnId } = createReasoningLiveProcess(
			`Lazy ${viewport.width}`,
			`Original context.\n\n${"A long paragraph continues with readable reasoning. ".repeat(140)}`,
		);
		let detailRequests = 0;
		page.on("request", (request) => {
			if (request.url().includes("/inspection?section=trace")) detailRequests++;
		});
		await page.goto(`/processes/${process.id}`);
		const preview = page.locator('[data-section="live-tail"] .thinking-preview-copy');
		await expect(preview).toBeVisible();
		const expand = page.locator(
			'[data-section="live-tail"] [data-action="open-reasoning-details"]',
		);
		await expand.hover();
		expect(detailRequests).toBe(0);
		const dimensions = await preview.evaluate((element) => {
			const clip = element.getBoundingClientRect();
			const tops = new Set<number>();
			const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
			const range = document.createRange();
			for (let node = text.nextNode(); node; node = text.nextNode()) {
				range.selectNodeContents(node);
				for (const rect of range.getClientRects()) {
					if (rect.width > 0 && rect.top >= clip.top - 1 && rect.bottom <= clip.bottom + 1)
						tops.add(Math.round(rect.top));
				}
			}
			return {
				height: clip.height,
				lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight),
				lines: tops.size,
				overflow: getComputedStyle(element).overflowY,
			};
		});
		expect(dimensions.lines).toBe(4);
		expect(Math.abs(dimensions.height - 4 * dimensions.lineHeight)).toBeLessThan(1);
		expect(dimensions.overflow).toBe("clip");
		emitThinkingDelta(process.id, runningTurnId, "\n \n\nNew paragraph.");
		await expect(preview).toContainText("New paragraph.");
		expect(await preview.evaluate((element) => element.getBoundingClientRect().height)).toBe(
			dimensions.height,
		);

		const { promise: gate, resolve: release } = Promise.withResolvers<void>();
		let captured = false;
		await page.route("**/inspection?section=trace*", async (route) => {
			const response = await route.fetch();
			captured = true;
			await gate;
			await route.fulfill({ response });
		});
		await expand.click();
		await expect(page.getByText("Loading trace…", { exact: true })).toBeVisible();
		await expect(
			page.getByRole("button", { name: "Return to process", exact: true }).last(),
		).toBeEnabled();
		await expect.poll(() => captured).toBe(true);
		emitThinkingDelta(process.id, runningTurnId, "\nBuffered while loading.");
		release();
		const overlay = page.locator('[data-role="inspector-scroll"]');
		await expect(overlay).toContainText("Original context.");
		await expect(overlay).toContainText("Buffered while loading.");
		expect((await overlay.textContent())?.match(/Buffered while loading\./g)).toHaveLength(1);
		await overlay.evaluate((element) => {
			element.scrollTop = 100;
			element.dispatchEvent(new Event("scroll"));
		});
		const readingPosition = await overlay.evaluate((element) => element.scrollTop);
		emitThinkingDelta(process.id, runningTurnId, "\nFurther output.");
		await expect(overlay).toContainText("Further output.");
		expect(await overlay.evaluate((element) => element.scrollTop)).toBe(readingPosition);
		await expect(page.getByText("New activity available", { exact: true })).toBeVisible();
		await page.getByRole("button", { name: "Follow live", exact: true }).click();
		await expect.poll(async () => bottomGap(await getScrollMetrics(overlay))).toBeLessThan(3);
		emitThinkingDelta(process.id, runningTurnId, "\nFollowing the new activity.");
		await expect(overlay).toContainText("Following the new activity.");
		await expect.poll(async () => bottomGap(await getScrollMetrics(overlay))).toBeLessThan(3);
		await page.getByRole("button", { name: "Return to process", exact: true }).click();
		const closedCount = detailRequests;
		emitThinkingDelta(process.id, runningTurnId, "\nClosed inspector activity.");
		await expect(preview).toContainText("Closed inspector activity.");
		expect(detailRequests).toBe(closedCount);
	});
}

async function relativeBounds(viewport: Locator, selector: string) {
	return viewport.evaluate((element, selector) => {
		const target = element.querySelector(selector);
		if (!target) throw new Error(`Missing scroll target: ${selector}`);
		const bounds = target.getBoundingClientRect();
		const top = element.getBoundingClientRect().top;
		return {
			top: bounds.top - top,
			bottom: bounds.bottom - top,
			clientHeight: element.clientHeight,
		};
	}, selector);
}

function bottomGap(metrics: Awaited<ReturnType<typeof getScrollMetrics>>) {
	return metrics.scrollHeight - metrics.clientHeight - metrics.scrollTop;
}

async function wheelAtLocator(
	page: Page,
	locator: Locator,
	deltaY: number,
	position: "center" | "top" = "center",
) {
	if (position === "center") {
		await locator.hover();
	} else {
		const box = await locator.boundingBox();
		if (!box) {
			throw new Error("Expected locator to have a bounding box for wheel scrolling");
		}
		await page.mouse.move(
			box.x + Math.min(24, box.width / 2),
			box.y + Math.min(24, box.height / 2),
		);
	}
	await page.mouse.wheel(0, deltaY);
}

async function wheelToBoundary(
	page: Page,
	locator: Locator,
	boundary: "top" | "bottom",
	thresholdPx = 50,
	position: "center" | "top" = "center",
) {
	// Keep native wheel input, but cover the remaining distance in one gesture.
	// Poll the boundary so an intercepted wheel fails here instead of silently
	// returning a viewport that never reached the requested position.
	await expect
		.poll(
			async () => {
				const metrics = await getScrollMetrics(locator);
				const remaining = boundary === "top" ? metrics.scrollTop : bottomGap(metrics);
				if (remaining > thresholdPx) {
					await wheelAtLocator(
						page,
						locator,
						(boundary === "top" ? -1 : 1) * Math.max(1200, remaining),
						position,
					);
				}
				return remaining;
			},
			{ timeout: 5_000, intervals: [50, 100] },
		)
		.toBeLessThanOrEqual(thresholdPx);
	return getScrollMetrics(locator);
}

async function expectScrollPositionStable(locator: Locator, scrollTop: number, tolerancePx = 50) {
	// Check every frame, including delayed anchor updates. A poll that succeeds
	// at the initial position would miss a subsequent snap back to current work.
	const maxDisplacement = await locator.evaluate(
		(element, expectedTop) =>
			new Promise<number>((resolve) => {
				const startedAt = performance.now();
				let maximum = 0;
				function sample() {
					maximum = Math.max(maximum, Math.abs(element.scrollTop - expectedTop));
					if (performance.now() - startedAt >= 300) resolve(maximum);
					else requestAnimationFrame(sample);
				}
				sample();
			}),
		scrollTop,
	);
	expect(maxDisplacement).toBeLessThan(tolerancePx);
}

async function wheelToApproxScrollTop(
	page: Page,
	locator: Locator,
	targetScrollTop: number,
	position: "center" | "top" = "center",
) {
	let metrics = await waitForScrollToSettle(locator);
	for (let attempt = 0; attempt < 40; attempt += 1) {
		const remaining = targetScrollTop - metrics.scrollTop;
		if (Math.abs(remaining) <= 150) return metrics;
		// Wheel dispatch does not await scrolling. Avoid queued input and overshoot
		// by waiting for each movement to settle before choosing the next delta.
		await wheelAtLocator(page, locator, remaining, position);
		await expect
			.poll(async () => Math.abs((await getScrollMetrics(locator)).scrollTop - metrics.scrollTop))
			.toBeGreaterThan(1);
		metrics = await waitForScrollToSettle(locator);
	}
	expect(Math.abs(metrics.scrollTop - targetScrollTop)).toBeLessThanOrEqual(150);
	return metrics;
}

async function waitForRunningTurnId(instanceId: string, turnId: string, timeoutMs = 5_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const currentExecution = ctx?.deps.processes.getById(instanceId)?.currentExecution ?? null;
		const currentTurnRecordId = (() => {
			if (!ctx || !currentExecution) return null;
			const start = ctx.deps.turnStarts.getById(currentExecution.id);
			return start?.state.kind === "accepted" ? start.state.turnRecordId : null;
		})();
		if (currentTurnRecordId) {
			const currentTurn = ctx?.deps.turnRecords.getById(currentTurnRecordId) ?? null;
			if (currentTurn?.turnId === turnId && currentTurn.status === "running") {
				return currentTurnRecordId;
			}
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	const process = ctx?.deps.processes.getById(instanceId);
	const turns = ctx?.deps.turnRecords
		.listByInstance(instanceId)
		.map(({ turnId, status, errorSummary }) => ({ turnId, status, errorSummary }));
	throw new Error(
		`Timed out waiting for accepted running turn ${turnId}: ${JSON.stringify({ selectedTurnId: process?.selectedTurnId, lifecycleStatus: process?.lifecycleStatus, turns })}`,
	);
}

async function selectCollapsedRailTurn(page: Page, turnRecordId: string) {
	const repeatedTurns = page.getByRole("button", { name: /Earlier updates/ });
	await expect(repeatedTurns).toHaveAttribute("aria-expanded", "false");
	await repeatedTurns.click();
	const turnButton = page.locator(`.rail-item[data-turn-record-id="${turnRecordId}"]`);
	await expect(turnButton).toBeVisible();
	await turnButton.click();
	return turnButton;
}

test.describe("rail scroll-anchor behavior", () => {
	test("collapses repeated history after scrolling out and reopens it on return", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1440, height: 1000 });
		const { process, firstTurnRecordId, secondTurnRecordId } = createRailSecondTurnNearTopProcess(
			"RAIL-REPEATED-SCROLL-001",
		);
		await page.goto(`/processes/${process.id}`);
		const repeatedTurns = page.getByRole("button", { name: /Earlier updates/ });
		await expect(repeatedTurns).toHaveAttribute("aria-expanded", "false");
		await repeatedTurns.click();
		const firstTurn = page.locator(`.rail-item[data-turn-record-id="${firstTurnRecordId}"]`);
		const secondTurn = page.locator(`.rail-item[data-turn-record-id="${secondTurnRecordId}"]`);
		await firstTurn.click();
		await expect(firstTurn).toHaveClass(/is-active/);
		await secondTurn.click();
		await expect(secondTurn).toHaveClass(/is-active/);
		await expect(repeatedTurns).toHaveAttribute("aria-expanded", "true");

		const chronicleScroll = page.locator('[data-role="chronicle-scroll"]');
		await wheelToBoundary(page, chronicleScroll, "bottom");
		await expect(repeatedTurns).toHaveAttribute("aria-expanded", "false");
		await expect(secondTurn).toHaveCount(0);
		const currentTurn = page.locator('[data-section="action-required-indicator"]');
		await expect(currentTurn).toHaveClass(/is-active/);
		// Collapsing history must not leave keyboard focus on a removed button.
		const focusedRailItem = page.locator(".rail-item:focus");
		await expect(focusedRailItem).toBeVisible();

		// Compact history requires reaching the actual start, not the helper’s 50px tolerance.
		const returnedViewport = await wheelToBoundary(page, chronicleScroll, "top", 0);
		expect(returnedViewport.scrollTop).toBe(0);
		await expect(repeatedTurns).toHaveAttribute("aria-expanded", "true");
		await expect(
			page.locator('[data-section="repeated-turns"] .rail-item.is-active'),
		).toBeVisible();
	});

	test("clicking a completed turn transfers the active highlight and positions its saved result near the top", async ({
		page,
	}) => {
		const process = createWaitingPoemProcess("RAIL-TURN-CLEAR-001", false);

		createPoemHistory(process.id);

		await page.goto(`/processes/${process.id}`);

		await page.waitForSelector('[data-page="process-detail"]');
		await page.waitForSelector('[data-section="leaf-outcome-actions"]', { timeout: 10000 });

		const actionRequiredButton = page.locator('[data-section="action-required-indicator"]');
		await expect(actionRequiredButton).toBeVisible();

		const firstTurnButton = page.locator(".rail-item[data-turn-record-id]").first();
		await expect(firstTurnButton).toBeVisible();

		await expect(actionRequiredButton).toHaveClass(/is-active/);

		const turnRecordId = await firstTurnButton.getAttribute("data-turn-record-id");
		if (!turnRecordId) throw new Error("Expected a historical turn record id");
		await firstTurnButton.click();
		const chronicleScroll = page.locator('[data-role="chronicle-scroll"]');
		await expect(async () => {
			const result = await relativeBounds(
				chronicleScroll,
				`[data-section="chronicle-turn"][data-turn-record-id="${turnRecordId}"] [data-section="turn-result"]`,
			);
			expect(result.top).toBeGreaterThanOrEqual(0);
			expect(result.top).toBeLessThanOrEqual(80);
		}).toPass({ timeout: 5_000 });

		// The clicked turn button should now be the only active rail item.
		await expect(actionRequiredButton).not.toHaveClass(/is-active/);
		await expect(firstTurnButton).toHaveClass(/is-active/);
	});

	test("clicking the second turn rail item moves the second turn near the top instead of leaving the first turn dominant", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1920, height: 1080 });
		const { process, firstTurnRecordId, secondTurnRecordId } = createRailSecondTurnNearTopProcess(
			"RAIL-SECOND-NEAR-TOP-001",
		);

		await page.goto(`/processes/${process.id}`);
		await page.waitForSelector('[data-page="process-detail"]');
		await page.waitForSelector('[data-section="chronicle-flow"]');

		const secondTurnButton = await selectCollapsedRailTurn(page, secondTurnRecordId);
		await expect(async () => {
			const chronicleScroll = page.locator('[data-role="chronicle-scroll"]');
			const first = await relativeBounds(
				chronicleScroll,
				`[data-section="chronicle-turn"][data-turn-record-id="${firstTurnRecordId}"]`,
			);
			const second = await relativeBounds(
				chronicleScroll,
				`[data-section="chronicle-turn"][data-turn-record-id="${secondTurnRecordId}"]`,
			);
			expect(second.top).toBeGreaterThanOrEqual(0);
			expect(second.top).toBeLessThanOrEqual(80);
			expect(first.bottom).toBeLessThanOrEqual(80);
		}).toPass({ timeout: 5_000 });
		await expect(secondTurnButton).toHaveClass(/is-active/);
	});

	test("clicking a short turn after a large result keeps the focused turn out of the lower third", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1920, height: 1080 });
		const { process, secondTurnRecordId } = createRailDeepShortTurnProcess(
			"RAIL-DEEP-SHORT-TURN-001",
		);

		await page.goto(`/processes/${process.id}`);
		await page.waitForSelector('[data-page="process-detail"]');
		await page.waitForSelector('[data-section="leaf-outcome"]');

		const secondTurnButton = await selectCollapsedRailTurn(page, secondTurnRecordId);
		await expect(async () => {
			const chronicleScroll = page.locator('[data-role="chronicle-scroll"]');
			const position = await relativeBounds(
				chronicleScroll,
				`[data-section="chronicle-turn"][data-turn-record-id="${secondTurnRecordId}"]`,
			);
			expect(position.top).toBeGreaterThanOrEqual(0);
			expect(position.top).toBeLessThanOrEqual(96);
			expect(position.top).toBeLessThan(position.clientHeight / 3);
		}).toPass({ timeout: 5_000 });
		await expect(secondTurnButton).toHaveClass(/is-active/);
	});

	test("keeps multi-line operator-decision rail items expanded when the rail overflows", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1440, height: 600 });
		const { process } = createPoemReviewWaitingProcess("RAIL-ACTION-DETAIL-001");

		await page.goto(`/processes/${process.id}`);
		await page.waitForSelector('[data-page="process-detail"]');
		await page.waitForSelector('[data-section="leaf-outcome-actions"]', { timeout: 10000 });

		const actionRequiredButton = page.locator('[data-section="action-required-indicator"]');
		await expect(actionRequiredButton).toBeVisible();

		await page.getByRole("button", { name: /Earlier updates/ }).click();
		const rail = page.locator('[data-section="turn-rail-list"]');
		await expect
			.poll(async () => {
				const metrics = await getScrollMetrics(rail);
				return metrics.scrollHeight - metrics.clientHeight;
			})
			.toBeGreaterThan(0);
		await actionRequiredButton.scrollIntoViewIfNeeded();
		await expect(actionRequiredButton.locator(".rail-detail")).toContainText(/decision/i);

		const layout = await actionRequiredButton.evaluate((element) => {
			const detail = element.querySelector<HTMLElement>(".rail-detail");
			return {
				clientHeight: element.clientHeight,
				scrollHeight: element.scrollHeight,
				detailHeight: detail?.getBoundingClientRect().height ?? 0,
			};
		});

		expect(layout.detailHeight).toBeGreaterThan(0);
		expect(layout.scrollHeight).toBeLessThanOrEqual(layout.clientHeight + 1);
	});
});

for (const { width, running } of [
	{ width: 390, running: false },
	{ width: 1440, running: false },
	{ width: 390, running: true },
	{ width: 1440, running: true },
]) {
	test(`retry history stays collapsible at ${width}px (running: ${running})`, async ({ page }) => {
		if (!ctx) throw new Error("Server context not initialized");
		const process = ctx.deps.processes.create({
			processId: "poem_creator_process",
			selectedTurnId: running ? "draft_poem" : "review_poem",
			lifecycleStatus: running ? "active" : "waiting",
			externalId: `RETRY-COLLAPSE-${width}`,
		});
		const ids = Array.from({ length: 6 }, (_, index) => `trn_retry_${process.id}_${index}`);
		for (const [index, id] of ids.entries()) {
			createAcceptedLlmTurn({
				id,
				instanceId: process.id,
				turnId: "draft_poem",
				turnType: "llm",
				status: index < 5 ? "failed" : running ? "running" : "succeeded",
				parentTurnRecordId: index ? ids[index - 1] : null,
				turnResultMarkdown: index < 5 ? null : "A quiet garden grows.",
				errorSummary: index < 5 ? "Preparation failed: dependency installation failed." : null,
				startedAt: new Date(Date.now() - (6 - index) * 60_000).toISOString(),
				endedAt:
					index === 5 && running
						? null
						: new Date(Date.now() - (6 - index) * 60_000 + 1_000).toISOString(),
			});
		}
		let progressAt = "";
		if (running) {
			progressAt = ctx.deps.events.create({
				instanceId: process.id,
				eventType: "turn.progress",
				data: {
					turnRecordId: ids[5],
					revision: 1,
					report: {
						title: "Draft progress",
						summary: "Reworking the poem",
						steps: [{ id: "draft", label: "Draft", status: "in_progress" }],
					},
				},
			}).createdAt;
		}

		await page.setViewportSize({ width, height: 844 });
		await page.goto(`/processes/${process.id}`);
		const history = page.locator('[data-section="retry-history"]');
		const summary = history.locator("summary");
		await expect(summary).toHaveText("5 earlier attempts");
		if (running) {
			await expect(page.locator('[data-section="live-tail"]')).toBeVisible();
			await expect(page.locator('[data-section="live-tail"]')).toContainText("Reworking the poem");
			await expect(
				page.locator(`[data-section="live-tail"] time[datetime="${progressAt}"]`),
			).toBeVisible();
			await expect(history.locator('[data-section="live-tail"]')).toHaveCount(0);
		}
		await summary.scrollIntoViewIfNeeded();
		await expect(history).not.toHaveAttribute("open", "");
		await summary.click();
		await expect(history).toHaveAttribute("open", "");
		await expect(history.locator('[data-section="chronicle-turn"]')).toHaveCount(5);
		await summary.click();
		await expect(history).not.toHaveAttribute("open", "");
		await summary.focus();
		await page.keyboard.press("Enter");
		await expect(history).toHaveAttribute("open", "");
		await page.keyboard.press("Enter");
		await expect(history).not.toHaveAttribute("open", "");
		// Let the collapsed chronicle's scroll-anchor update finish before opening rail history.
		await waitForScrollToSettle(page.locator('[data-role="chronicle-scroll"]'));
		if (width < 1024) await page.getByRole("button", { name: /^Quick nav/ }).click();
		const historyToggle = page.getByRole("button", { name: /^Earlier attempts/ });
		if ((await historyToggle.getAttribute("aria-expanded")) !== "true") await historyToggle.click();
		await page.getByRole("button", { name: /Attempt 3 of 6/ }).click();
		await expect(history).toHaveAttribute("open", "");
		await expect(history.locator(`[data-turn-record-id="${ids[2]}"]`)).toBeInViewport();
		await summary.scrollIntoViewIfNeeded();
		await summary.click();
		await expect(history).not.toHaveAttribute("open", "");
		await page.goto(
			`/processes/${process.id}?inspect=execution&turnRecordId=${ids[2]}&section=trace`,
		);
		await expect(page.locator('[data-section="process-inspector"]')).toBeVisible();
		await page.getByRole("button", { name: "Show in chronicle", exact: true }).click();
		await expect(history).toHaveAttribute("open", "");
		await expect(history.locator(`[data-turn-record-id="${ids[2]}"]`)).toBeInViewport();
	});
}

async function openReasoningLiveProcess(page: Page, label: string) {
	const fixture = createReasoningLiveProcess(label);
	await page.goto(`/processes/${fixture.process.id}`);
	await page.waitForSelector('[data-section="live-tail"]');
	await page.waitForSelector('[data-section="live-tail"] [data-section="thinking-preview"]');
	await expect(
		page.locator('[data-section="live-tail"] [data-section="reasoning-timeline"]'),
	).toHaveCount(0);
	const livePreview = page.locator('[data-section="live-tail"] [data-section="thinking-preview"]');
	return { ...fixture, livePreview };
}

async function openRepositoryReasoningProcess(page: Page, label: string) {
	await page.setViewportSize({ width: 1920, height: 1080 });
	const fixture = createRepositoryChangePlanThenImplementReasoningProcess(label);
	await page.goto(`/processes/${fixture.process.id}`);
	const chronicleScroll = page.locator('[data-role="chronicle-scroll"]');
	const liveTail = page.locator('[data-section="live-tail"]');
	await expect(chronicleScroll).toBeVisible();
	await expect(
		page.locator('[data-section="leaf-outcome"][data-renderer-mode="fallback"]'),
	).toHaveCount(1);
	await expect(page.locator('[data-section="leaf-outcome"]')).toContainText(
		"Candidate implementation plan",
	);
	return { ...fixture, chronicleScroll, liveTail };
}

async function expectChronicleOverflow(chronicleScroll: Locator) {
	await expect(chronicleScroll).toBeVisible();
	const metrics = await getScrollMetrics(chronicleScroll);
	expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
	return metrics;
}

test("reveals the unanswered question on a short phone and respects reading history", async ({
	page,
}) => {
	if (!ctx) throw new Error("Server context not initialized");
	const { process, runningTurnId } = createActivePoemProcess("QUESTION-READING");
	ctx.deps.questionRequests.createIdempotent({
		instanceId: process.id,
		turnRecordId: runningTurnId,
		toolCallId: "tool-questions",
		questions: [
			createTestQuestion({
				question: "Which garden should the poem describe?",
				options: [
					{ id: "question_1_option_1", label: "Rooftop", details: "Planters at sunset" },
					{ id: "question_1_option_2", label: "Courtyard", details: "Lilacs in spring" },
				],
			}),
		],
	});
	await page.setViewportSize({ width: 320, height: 568 });
	await page.goto("/");
	const queue = page.getByRole("region", { name: /Needs attention/ });
	const entry = queue.getByRole("link", { name: /Answer question.*QUESTION-READING/ });
	await expect(entry).toBeVisible();
	await entry.click();
	await expect(page).toHaveURL(`/processes/${process.id}`);
	const question = page.getByText("Which garden should the poem describe?", { exact: true });
	await expect(question).toBeInViewport({ ratio: 1 });
	await expect(page.getByText("Courtyard", { exact: true })).toBeInViewport({ ratio: 1 });
	const scroll = page.locator('[data-role="chronicle-scroll"]');
	await wheelToBoundary(page, scroll, "top", 50, "top");
	await expectScrollPositionStable(scroll, 0);
	await expect(question).not.toBeInViewport();
	await page.keyboard.press(".");
	await expect(question).toBeInViewport({ ratio: 1 });
});

for (const width of [1440, 390]) {
	test(`keeps approval options keyboard accessible and inline at ${width}px`, async ({
		page,
	}, testInfo) => {
		await page.setViewportSize({ width, height: 900 });
		const { process } = createRepositoryChangePlanThenImplementReasoningProcess(
			`PLAN-APPROVAL-${width}`,
			true,
		);
		let submissions = 0;
		page.on("request", (request) => {
			if (
				request.method() === "POST" &&
				request.url().endsWith(`/processes/${process.id}/actions/approve_plan`)
			)
				submissions++;
		});
		await page.goto(`/processes/${process.id}`);
		const card = page.getByRole("region", { name: "Process decision" });
		const caret = card.getByRole("button", { name: "Options for Approve plan" });
		const approval = card.getByRole("button", { name: "Approve plan", exact: true });
		const revision = card.getByRole("button", { name: "Request revision", exact: true });
		const model = card.getByLabel("Next-turn model", { exact: true });
		await expect(approval).toBeVisible();
		await expect(revision).toBeVisible();
		await caret.focus();
		await caret.press("Enter");
		await expect(caret).toHaveAttribute("aria-expanded", "true");
		await expect(model).toBeVisible();
		await expect(caret).toBeFocused();
		await expect(card.getByRole("button", { name: "Run with settings" })).toBeEnabled();
		await expect(model.locator("option:checked")).toContainText(fixtureModelProfile.id);
		await page.evaluate(() => document.fonts.ready);
		await card.scrollIntoViewIfNeeded();
		await page.screenshot({
			path: testInfo.outputPath(`approval-${width}.png`),
			animations: "disabled",
		});
		const layout = await card.evaluate((element) => {
			const style = getComputedStyle(element);
			const row = element
				.querySelector('[aria-label="Available actions"]')
				?.getBoundingClientRect();
			const form = element.querySelector("form")?.getBoundingClientRect();
			const sides = ["top", "right", "bottom", "left"];
			return {
				sidesAreOnePixel: sides.every(
					(side) => style.getPropertyValue(`border-${side}-width`) === "1px",
				),
				borderColors: sides.map((side) => style.getPropertyValue(`border-${side}-color`)),
				formBelowRow: Boolean(row && form && form.top >= row.bottom),
				fits: element.scrollWidth <= element.clientWidth,
			};
		});
		expect(layout.sidesAreOnePixel).toBe(true);
		expect(new Set(layout.borderColors).size).toBe(1);
		expect(layout.formBelowRow).toBe(true);
		expect(layout.fits).toBe(true);
		await expect(card.getByText("Action required", { exact: true })).toHaveCount(0);
		await caret.press("Space");
		await expect(caret).toHaveAttribute("aria-expanded", "false");
		await expect(model).toBeHidden();
		await caret.press("Space");
		const cancel = card.getByRole("button", { name: "Cancel", exact: true });
		await cancel.focus();
		await cancel.press("Enter");
		await expect(caret).toBeFocused();
		await expect(caret).toHaveAttribute("aria-expanded", "false");
		expect(submissions).toBe(0);
		await approval.click();
		await expect.poll(() => submissions).toBe(1);
	});
}

test.describe("chronicle scroll behavior", () => {
	test("keeps the outer chronicle manually scrollable while live reasoning streams", async ({
		page,
	}) => {
		const { process, runningTurnId, livePreview } = await openReasoningLiveProcess(
			page,
			"SCROLL-REASONING-OUTER-001",
		);
		const chronicleScroll = page.locator('[data-role="chronicle-scroll"]');
		await expectChronicleOverflow(chronicleScroll);

		await expect(livePreview).toContainText("Thought line");
		await wheelToBoundary(page, chronicleScroll, "top", 50, "top");

		emitThinkingDelta(process.id, runningTurnId, "More streamed reasoning after page scroll.\n");
		await expect(livePreview).toContainText("More streamed reasoning after page scroll.");
		await expect(
			page.locator('[data-section="live-tail"] [data-section="reasoning-timeline"]'),
		).toHaveCount(0);
		await expectScrollPositionStable(chronicleScroll, 0);
	});

	test("keeps a mid-history desktop chronicle position stable while repository-change reasoning streams", async ({
		page,
	}) => {
		const { process, runningTurnId, chronicleScroll } = await openRepositoryReasoningProcess(
			page,
			"SCROLL-DESKTOP-LONG-PLAN-LIVE-IMPLEMENT-001",
		);
		await page.waitForSelector('[data-section="live-tail"]');
		const livePreview = page.locator(
			'[data-section="live-tail"] [data-section="thinking-preview"]',
		);
		await expect(livePreview).toContainText(
			"Start implementing the approved outcome simplification flow.",
		);
		const readingPosition = await chronicleScroll.evaluate((element) => {
			element.scrollTop = Math.max((element.scrollHeight - element.clientHeight) / 2, 0);
			element.dispatchEvent(new Event("scroll", { bubbles: true }));
			return element.scrollTop;
		});
		await expectScrollPositionStable(chronicleScroll, readingPosition, 20);

		emitThinkingDelta(process.id, runningTurnId, "Desktop reasoning delta 1.\n");
		await expect(livePreview).toContainText("Desktop reasoning delta 1.");
		emitThinkingDelta(process.id, runningTurnId, "Desktop reasoning delta 2.\n");
		await expect(livePreview).toContainText("Desktop reasoning delta 2.");
		await expectScrollPositionStable(chronicleScroll, readingPosition, 150);
	});

	test("keeps a followed live tail pinned to the bottom when earlier result content grows", async ({
		page,
	}) => {
		const { chronicleScroll, liveTail } = await openRepositoryReasoningProcess(
			page,
			"SCROLL-LIVE-TAIL-PRIOR-GROWTH-001",
		);
		await expect(liveTail).toBeVisible();

		await expect
			.poll(async () => bottomGap(await getScrollMetrics(chronicleScroll)))
			.toBeLessThanOrEqual(24);
		await expect(chronicleScroll).toHaveAttribute("data-layout-observer-ready", "true");

		await page
			.locator('[data-section="leaf-outcome"]')
			.first()
			.evaluate((element) => {
				const lateContent = document.createElement("div");
				lateContent.setAttribute("data-test-id", "late-result-growth");
				lateContent.style.minHeight = "1800px";
				lateContent.textContent =
					"Late renderer/layout growth above the live tail should not move the followed turn out of view.";
				element.appendChild(lateContent);
			});

		// The followed live tail re-pins via a resize observer, which can take a
		// few frames to fire under load. Poll for the settled bottom gap instead
		// of asserting after a fixed wait.
		await expect
			.poll(async () => bottomGap(await getScrollMetrics(chronicleScroll)))
			.toBeLessThanOrEqual(80);
		await expect(liveTail).toBeInViewport();
		await expect(page.locator('.rail-item[data-turn-status="in_progress"]')).toHaveAttribute(
			"data-active",
			"true",
		);
	});

	test("keeps the outer chronicle scrollable through auto-review placeholder-to-streaming transition", async ({
		page,
	}) => {
		if (!ctx) throw new Error("Server context not initialized");
		const response = await postImmediateLaunch(
			`http://127.0.0.1:${process.env.LEITWERK_BROWSER_API_PORT}`,
			"poem_creator_process.poem_creator_ui",
			{ launcherInput: { prompt: "Write a garden poem." }, modelConfig: {} },
		);
		expect(response.status, await response.clone().text()).toBe(201);
		const { process: launched } = (await response.json()) as { process: { id: string } };
		await expect
			.poll(() => ({
				selectedTurnId: ctx?.deps.processes.getById(launched.id)?.selectedTurnId,
				lifecycleStatus: ctx?.deps.processes.getById(launched.id)?.lifecycleStatus,
				errors: ctx?.deps.turnRecords
					.listByInstance(launched.id)
					.map((t) => t.errorSummary)
					.filter(Boolean),
			}))
			.toEqual({ selectedTurnId: "poem_review", lifecycleStatus: "waiting", errors: [] });
		createPoemHistory(launched.id, 5);

		await page.goto(`/processes/${launched.id}`);
		await page.waitForSelector('[data-section="leaf-outcome-actions"]');

		const review = Promise.withResolvers<void>();
		reviewResponse = review.promise;
		try {
			const runAutoReviewButton = page.locator('[data-action-id="run_poem_auto_review"]');
			await expect(runAutoReviewButton).toBeVisible();
			await expect(
				page.getByRole("button", { name: "Options for Run automated review" }),
			).toBeVisible();
			await runAutoReviewButton.click();

			const runningTurnId = await waitForRunningTurnId(launched.id, "review_poem_draft");

			const chronicleScroll = page.locator('[data-role="chronicle-scroll"]');
			const liveTail = page.locator('[data-section="live-tail"][data-turn-id="review_poem_draft"]');
			await expect(liveTail).toBeVisible();
			await wheelToBoundary(page, chronicleScroll, "bottom", 50, "top");
			await waitForScrollToSettle(chronicleScroll);
			await expect(liveTail).toBeInViewport();
			await expect(
				page.locator('[data-section="live-tail"] [data-section="reasoning-timeline"]'),
			).toHaveCount(0);
			await wheelToBoundary(page, chronicleScroll, "top", 50, "top");
			const waitingScrollMetrics = await getScrollMetrics(chronicleScroll);
			expect(waitingScrollMetrics.scrollTop).toBeLessThan(50);

			emitThinkingDelta(launched.id, runningTurnId, "Streaming thought 1 after placeholder.\n");
			await page.waitForSelector('[data-section="live-tail"] [data-section="thinking-preview"]');
			await expect(
				page.locator('[data-section="live-tail"] [data-section="reasoning-timeline"]'),
			).toHaveCount(0);
			await expectScrollPositionStable(chronicleScroll, 0);

			await wheelToBoundary(page, chronicleScroll, "bottom", 50, "top");
			expect(bottomGap(await getScrollMetrics(chronicleScroll))).toBeLessThan(100);

			emitThinkingDelta(launched.id, runningTurnId, "Streaming thought 2 while still running.\n");
			await expect(liveTail.locator('[data-section="thinking-preview"]')).toContainText(
				"Streaming thought 2 while still running.",
			);

			await wheelToBoundary(page, chronicleScroll, "top", 50, "top");
			await expectScrollPositionStable(chronicleScroll, 0);
		} finally {
			// Dispose the streamed view before releasing the model during fixture cleanup.
			try {
				await page.close();
			} finally {
				review.resolve();
				reviewResponse = undefined;
			}
		}
	});

	test("can scroll up during live render while turn is running", async ({ page }) => {
		const { process } = createActivePoemProcess("SCROLL-LIVE-001");
		await page.goto(`/processes/${process.id}`);
		await page.waitForSelector('[data-page="process-detail"]');
		await page.waitForSelector('[data-section="live-tail"]', { timeout: 5000 });

		const chronicleScroll = page.locator('[data-role="chronicle-scroll"]');
		const initialMetrics = await expectChronicleOverflow(chronicleScroll);
		expect(bottomGap(initialMetrics)).toBeLessThan(50);

		await wheelToBoundary(page, chronicleScroll, "top", 50, "top");
		await expectScrollPositionStable(chronicleScroll, 0);
	});

	test("follows the action section on completion and still allows scrolling into history", async ({
		page,
	}) => {
		const { process, runningTurnId } = createActivePoemProcess("SCROLL-DYNAMIC-001");
		await page.goto(`/processes/${process.id}`);
		await page.waitForSelector('[data-page="process-detail"]');
		await page.waitForSelector('[data-section="live-tail"]');
		const actionSection = page.locator('[data-section="leaf-outcome-actions"]');
		await expect(actionSection).toHaveCount(0);

		const chronicleScroll = page.locator('[data-role="chronicle-scroll"]');
		const initialMetrics = await expectChronicleOverflow(chronicleScroll);
		expect(bottomGap(initialMetrics)).toBeLessThan(50);

		completePoemTurn(process.id, runningTurnId);
		await page.waitForSelector('[data-section="leaf-outcome-actions"]', { timeout: 10000 });
		await expect
			.poll(async () => bottomGap(await getScrollMetrics(chronicleScroll)))
			.toBeLessThan(200);
		await expect(actionSection).toBeInViewport();
		await wheelToBoundary(page, chronicleScroll, "top", 50, "top");
		await expectScrollPositionStable(chronicleScroll, 0);
	});

	test("waiting actions allow leaving the bottom and retaining a mid-history position", async ({
		page,
	}) => {
		const process = createWaitingPoemProcess("SCROLL-TEST-002", false);

		for (let i = 0; i < 5; i++) {
			createAcceptedLlmTurn({
				id: `trn_lock_${process.id}_${i}`,
				instanceId: process.id,
				turnId: "draft_poem",
				turnType: "llm",
				status: "succeeded",
				turnResultMarkdown:
					`## Poem Section ${i + 1}\n\n${"This is paragraph content that takes up space. ".repeat(50)}\n\n`.repeat(
						3,
					),
				startedAt: new Date(Date.now() - (5 - i) * 60000).toISOString(),
				endedAt: new Date(Date.now() - (5 - i) * 60000 + 30000).toISOString(),
			});
		}

		await page.goto(`/processes/${process.id}`);
		await page.waitForSelector('[data-section="leaf-outcome-actions"]', { timeout: 10000 });

		const chronicleScroll = page.locator('[data-role="chronicle-scroll"]');

		await expectChronicleOverflow(chronicleScroll);
		await wheelToBoundary(page, chronicleScroll, "bottom");
		// Aim at the center: sticky content near the top must not intercept input.
		await expect
			.poll(async () => {
				const gap = bottomGap(await getScrollMetrics(chronicleScroll));
				if (gap <= 100) await wheelAtLocator(page, chronicleScroll, -500);
				return gap;
			})
			.toBeGreaterThan(100);

		// Try to scroll to a middle position using wheel scrolling only
		await wheelToBoundary(page, chronicleScroll, "top", 50, "top");
		const topMetrics = await getScrollMetrics(chronicleScroll);
		const targetScrollTop = (topMetrics.scrollHeight - topMetrics.clientHeight) / 2;
		const reachedMetrics = await wheelToApproxScrollTop(
			page,
			chronicleScroll,
			targetScrollTop,
			"top",
		);

		await expectScrollPositionStable(chronicleScroll, reachedMetrics.scrollTop, 150);
	});
});

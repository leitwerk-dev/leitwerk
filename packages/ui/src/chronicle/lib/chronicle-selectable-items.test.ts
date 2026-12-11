import { describe, expect, it } from "vitest";
import { formatTurnId } from "../../lib/format.js";
import type {
	ChronicleProjectedTurnRailItem,
	ChronicleProjection,
	ChronicleTurnClusterItem,
} from "./chronicle-projection.js";
import {
	buildChronicleSelectableItems,
	CHRONICLE_ACTION_SECTION_ANCHOR_ID,
	moveChronicleAnchorByOffset,
	resolveChronicleRailAnchorIdFromActiveAnchor,
	resolveChronicleTurnRecordIdForAnchor,
} from "./chronicle-selectable-items.js";

const defaultTurnFacts = {
	startedAt: null,
	endedAt: null,
} as const;

function createProjection(): Pick<
	ChronicleProjection,
	"promptItem" | "turnRailItems" | "terminalRailItem" | "timelineItems"
> {
	return {
		promptItem: {
			kind: "prompt",
			anchorId: "chronicle-prompt",
			createdAt: null,
			text: "Prompt",
			preview: "Prompt",
		},
		turnRailItems: [
			{
				turnRecordId: "trn_one",
				retryLineageRootTurnRecordId: "trn_one",
				turnId: "turn_one",
				title: "Turn One",
				status: "completed",
				createdAt: "2026-04-18T10:00:00.000Z",
				shape: "circle",
				presentation: "llm_turn",
				hierarchy: "primary",
				kindLabel: "LLM turn",
				anchorId: "chronicle-turn-trn_one",
			},
			{
				turnRecordId: "trn_two",
				turnId: "turn_two",
				title: "Turn Two",
				status: "completed",
				createdAt: "2026-04-18T10:01:00.000Z",
				shape: "pill",
				presentation: "operator_decision",
				hierarchy: "secondary",
				kindLabel: "Operator decision",
				anchorId: "chronicle-turn-trn_two",
			},
		],
		terminalRailItem: {
			terminalStatus: "aborted",
			anchorId: "chronicle-terminal-aborted",
			title: "Aborted",
		},
		timelineItems: [
			{
				kind: "prompt",
				anchorId: "chronicle-prompt",
				createdAt: null,
				text: "Prompt",
				preview: "Prompt",
			},
			{
				kind: "turn_cluster",
				chronologyAt: "2026-04-18T10:00:00.000Z",
				anchorId: "chronicle-turn-trn_one",
				turnRecordId: "trn_one",
				turnId: "turn_one",
				title: "Turn One",
				createdAt: "2026-04-18T10:00:00.000Z",
				turnPresentation: "llm_turn",
				sections: [],
				modelProfileId: null,
				usage: null,
				triggeringInput: null,
				piInput: null,
				facts: defaultTurnFacts,
			},
			{
				kind: "leaf_outcome",
				chronologyAt: "2026-04-18T10:00:30.000Z",
				anchorId: "chronicle-leaf-outcome-snp_1",
				instanceId: "agt_1",
				snapshotId: "snp_1",
				leafEntryId: "leaf_1",
				turnRecordId: "trn_one",
				title: "Result",
				ownerTurnTitle: "Turn One",
				rendererId: null,
				schemaVersion: null,
				props: {},
				fallbackMarkdown: null,
				status: "ready",
				warningCode: null,
				warningMessage: null,
				anchoredAt: "2026-04-18T10:00:30.000Z",
				createdAt: "2026-04-18T10:00:31.000Z",
				processLifecycleStatus: "waiting",
				processSelectedTurnId: "turn_two",
				processUpdatedAt: "2026-04-18T10:00:32.000Z",
			},
			{
				kind: "turn_cluster",
				chronologyAt: "2026-04-18T10:01:00.000Z",
				anchorId: "chronicle-turn-trn_two",
				turnRecordId: "trn_two",
				turnId: "turn_two",
				title: "Turn Two",
				createdAt: "2026-04-18T10:01:00.000Z",
				turnPresentation: "operator_decision",
				sections: [],
				modelProfileId: null,
				usage: null,
				triggeringInput: null,
				piInput: null,
				facts: defaultTurnFacts,
			},
		],
	};
}

function createRetryProjection() {
	const projection = createProjection();
	const retry = {
		anchorId: "chronicle-live-trn_three",
		turnRecordId: "trn_three",
		turnId: "turn_one",
		title: "Turn One",
	};
	projection.turnRailItems = [
		projection.turnRailItems[0],
		{
			...projection.turnRailItems[0],
			...retry,
			status: "in_progress",
			createdAt: "2026-04-18T10:02:00.000Z",
		},
	];
	projection.terminalRailItem = null;
	projection.timelineItems = [
		...projection.timelineItems.slice(0, 2),
		{
			...retry,
			kind: "live_tail",
			state: "waiting",
			stateLabel: "Waiting for activity",
			copy: "Waiting for more activity…",
			reasoningSection: null,
			toolCall: null,
			eventWindowTruncated: false,
			modelProfileId: null,
			triggeringInput: null,
			piInput: null,
			facts: defaultTurnFacts,
		},
	];
	return projection;
}

describe("chronicle selectable items", () => {
	it("builds one ordered list for prompt, turns, terminal, and action without leaf-outcome waypoints", () => {
		const projection = createProjection();
		const items = buildChronicleSelectableItems({
			projection,
			externalWaitingTurnId: "turn_two",
			pendingRailItem: {
				label: "Operator decision",
				title: "Decide what happens next",
				tone: "operator_decision",
			},
		});

		expect(items.map((item) => item.anchorId)).toEqual([
			"chronicle-prompt",
			"chronicle-turn-trn_one",
			"chronicle-turn-trn_two",
			"chronicle-terminal-aborted",
			CHRONICLE_ACTION_SECTION_ANCHOR_ID,
		]);
		expect(items.some((item) => item.anchorId === "chronicle-leaf-outcome-snp_1")).toBe(false);
		expect(items.some((item) => item.kind === "leaf_outcome")).toBe(false);
	});

	it("merges external waiting into the latest matching turn and preserves both navigation anchors", () => {
		const projection = createProjection();
		projection.terminalRailItem = null;
		projection.turnRailItems[1].turnId = "turn_one";
		projection.turnRailItems[1].title = "Turn One";
		projection.timelineItems = projection.timelineItems.map((item) =>
			item.kind === "turn_cluster" && item.turnRecordId === "trn_two"
				? { ...item, turnId: "turn_one", title: "Turn One" }
				: item.kind === "leaf_outcome"
					? { ...item, turnRecordId: "trn_two" }
					: item,
		);
		const items = buildChronicleSelectableItems({
			projection,
			externalWaitingTurnId: "turn_one",
			pendingRailItem: {
				label: "External trigger",
				title: "Waiting for an update",
				tone: "external_trigger",
			},
		});

		expect(items).toHaveLength(3);
		expect(items[1]).toMatchObject({ turnRecordId: "trn_one", status: "completed" });
		expect(items[2]).toMatchObject({
			kind: "turn",
			turnRecordId: "trn_two",
			title: "Turn One",
			status: "waiting",
			detail: "Waiting for an event",
			anchorId: CHRONICLE_ACTION_SECTION_ANCHOR_ID,
		});
		for (const anchorId of ["chronicle-turn-trn_two", "chronicle-leaf-outcome-snp_1"]) {
			expect(resolveChronicleRailAnchorIdFromActiveAnchor(projection, items, anchorId)).toBe(
				CHRONICLE_ACTION_SECTION_ANCHOR_ID,
			);
		}
		expect(resolveChronicleTurnRecordIdForAnchor(items, CHRONICLE_ACTION_SECTION_ANCHOR_ID)).toBe(
			"trn_two",
		);
		expect(moveChronicleAnchorByOffset(items, "chronicle-turn-trn_one", 1)).toBe(
			CHRONICLE_ACTION_SECTION_ANCHOR_ID,
		);
		expect(moveChronicleAnchorByOffset(items, CHRONICLE_ACTION_SECTION_ANCHOR_ID, -1)).toBe(
			"chronicle-turn-trn_one",
		);
	});

	it("keeps a repeated external wait after intervening turns without relabeling history", () => {
		const projection = { ...createProjection(), terminalRailItem: null };
		const items = buildChronicleSelectableItems({
			projection,
			externalWaitingTurnId: "turn_one",
			pendingRailItem: {
				label: "External trigger",
				title: "Waiting for an update",
				tone: "external_trigger",
			},
		});
		expect(items.map((item) => item.anchorId)).toEqual([
			"chronicle-prompt",
			"chronicle-turn-trn_one",
			"chronicle-turn-trn_two",
			CHRONICLE_ACTION_SECTION_ANCHOR_ID,
		]);
		expect(items[1]).toMatchObject({ turnRecordId: "trn_one", status: "completed" });
		expect(items[2]).toMatchObject({ turnRecordId: "trn_two", status: "completed" });
		expect(items[3]).toMatchObject({ kind: "action", tone: "external_trigger" });
		expect(moveChronicleAnchorByOffset(items, "chronicle-turn-trn_two", 1)).toBe(
			CHRONICLE_ACTION_SECTION_ANCHOR_ID,
		);
		expect(
			resolveChronicleRailAnchorIdFromActiveAnchor(projection, items, "chronicle-turn-trn_one"),
		).toBe("chronicle-turn-trn_one");
	});

	it("keeps external waiting separate when its turn has no recorded card", () => {
		const items = buildChronicleSelectableItems({
			projection: { ...createProjection(), terminalRailItem: null },
			externalWaitingTurnId: "unrecorded_turn",
			pendingRailItem: {
				label: "External trigger",
				title: "Waiting for an update",
				tone: "external_trigger",
			},
		});
		expect(items).toHaveLength(4);
		expect(
			items.filter((item) => item.kind === "turn" && item.status === "completed"),
		).toHaveLength(2);
		expect(items.at(-1)).toMatchObject({ kind: "action", tone: "external_trigger" });
	});

	it("retains adjacent retry attempts as selectable rail items", () => {
		const items = buildChronicleSelectableItems({
			projection: createRetryProjection(),
			pendingRailItem: null,
		});

		expect(items.map((item) => item.anchorId)).toContain("chronicle-turn-trn_one");
		expect(items.map((item) => item.anchorId)).toContain("chronicle-live-trn_three");
	});

	it("labels automatic turns as automation instead of operator work", () => {
		const projection = createProjection();
		const items = buildChronicleSelectableItems({
			projection: {
				...projection,
				turnRailItems: [
					projection.turnRailItems[0],
					{
						turnRecordId: "trn_auto",
						turnId: "commit_and_merge",
						title: "Commit And Merge",
						status: "completed",
						createdAt: "2026-04-18T10:01:00.000Z",
						shape: "circle",
						presentation: "automatic_turn",
						hierarchy: "primary",
						kindLabel: "Automation",
						anchorId: "chronicle-turn-trn_auto",
					},
				],
				timelineItems: [
					projection.timelineItems[0],
					projection.timelineItems[1],
					{
						kind: "turn_cluster",
						chronologyAt: "2026-04-18T10:01:00.000Z",
						anchorId: "chronicle-turn-trn_auto",
						turnRecordId: "trn_auto",
						turnId: "commit_and_merge",
						title: "Commit And Merge",
						createdAt: "2026-04-18T10:01:00.000Z",
						turnPresentation: "automatic_turn",
						sections: [],
						modelProfileId: null,
						usage: null,
						triggeringInput: null,
						piInput: null,
						facts: defaultTurnFacts,
					},
				],
				terminalRailItem: null,
			},
			pendingRailItem: null,
		});

		expect(items.find((item) => item.anchorId === "chronicle-turn-trn_auto")).toMatchObject({
			kind: "turn",
			tone: "automatic_turn",
			markerText: "Auto",
			label: "Automation",
		});
	});

	it("moves through the turn-level anchors, skipping leaf outcomes", () => {
		const projection = createProjection();
		const items = buildChronicleSelectableItems({
			projection: { ...projection, terminalRailItem: null },
			pendingRailItem: null,
		});

		expect(moveChronicleAnchorByOffset(items, "chronicle-turn-trn_one", 1)).toBe(
			"chronicle-turn-trn_two",
		);
		expect(moveChronicleAnchorByOffset(items, "chronicle-turn-trn_one", -1)).toBe(
			"chronicle-prompt",
		);
		expect(moveChronicleAnchorByOffset(items, null, -1)).toBe("chronicle-turn-trn_one");
	});

	it("merges recovery into its failed turn and resolves both anchors to one waypoint", () => {
		const projection = createProjection();
		projection.terminalRailItem = null;
		projection.turnRailItems[1].shape = "square";
		const items = buildChronicleSelectableItems({
			projection,
			pendingRailItem: {
				label: "Current turn",
				title: "Implement needs recovery",
				tone: "error_recovery",
				relatedTurnRecordId: "trn_two",
				detail: "Worker disconnected",
			},
		});

		expect(items.filter((item) => item.kind === "action")).toHaveLength(0);
		expect(items.at(-1)).toMatchObject({
			kind: "turn",
			anchorId: "chronicle-turn-trn_two",
			detail: "Worker disconnected",
		});
		for (const anchor of ["chronicle-turn-trn_two", CHRONICLE_ACTION_SECTION_ANCHOR_ID]) {
			expect(resolveChronicleRailAnchorIdFromActiveAnchor(projection, items, anchor)).toBe(
				"chronicle-turn-trn_two",
			);
			expect(resolveChronicleTurnRecordIdForAnchor(items, anchor)).toBe("trn_two");
			expect(moveChronicleAnchorByOffset(items, anchor, -1)).toBe("chronicle-turn-trn_one");
		}
	});

	it.each([
		undefined,
		"trn_not_loaded",
	])("keeps standalone recovery when its exact turn record is unavailable: %s", (relatedTurnRecordId) => {
		const projection = createProjection();
		projection.turnRailItems[1].shape = "square";
		const items = buildChronicleSelectableItems({
			projection,
			pendingRailItem: {
				label: "Process issue",
				title: "Worker disconnected",
				tone: "error_recovery",
				relatedTurnRecordId,
			},
		});
		expect(items.at(-1)).toMatchObject({
			kind: "action",
			anchorId: CHRONICLE_ACTION_SECTION_ANCHOR_ID,
		});
		expect(items.filter((item) => item.kind === "turn")).toHaveLength(2);
	});

	it("attaches recovery only to the current attempt of a repeated failed turn", () => {
		const projection = createProjection();
		for (const item of projection.turnRailItems) {
			item.turnId = "turn_one";
			item.shape = "square";
		}
		const items = buildChronicleSelectableItems({
			projection,
			pendingRailItem: {
				label: "Current turn",
				title: "Turn One",
				tone: "error_recovery",
				relatedTurnRecordId: "trn_two",
				detail: "Second attempt failed",
			},
		});
		const turns = items.filter((item) => item.kind === "turn");
		expect(turns).toHaveLength(2);
		expect(turns[0].recoveryAnchorId).toBeUndefined();
		expect(turns[1].recoveryAnchorId).toBe(CHRONICLE_ACTION_SECTION_ANCHOR_ID);
	});

	it("maps historical retry anchors to the selected historical attempt", () => {
		const projection = createRetryProjection();
		const items = buildChronicleSelectableItems({
			projection,
			pendingRailItem: null,
		});

		expect(
			resolveChronicleRailAnchorIdFromActiveAnchor(projection, items, "chronicle-turn-trn_one"),
		).toBe("chronicle-turn-trn_one");
	});

	it("resolves associated turn ids for turn and recovery action anchors and skips leaf outcomes", () => {
		const projection = createProjection();
		const items = buildChronicleSelectableItems({
			projection,
			pendingRailItem: {
				label: "Current turn",
				title: "Implement needs recovery",
				tone: "error_recovery",
				relatedTurnRecordId: "trn_two",
			},
		});

		expect(resolveChronicleTurnRecordIdForAnchor(items, "chronicle-turn-trn_one")).toBe("trn_one");
		// Leaf outcomes are not selectable rail items, so their anchor resolves to null here.
		// Scroll sync maps the leaf-outcome viewport anchor to its parent turn instead.
		expect(resolveChronicleTurnRecordIdForAnchor(items, "chronicle-leaf-outcome-snp_1")).toBeNull();
		expect(
			resolveChronicleRailAnchorIdFromActiveAnchor(
				projection,
				items,
				"chronicle-leaf-outcome-snp_1",
			),
		).toBe("chronicle-turn-trn_one");
		expect(resolveChronicleTurnRecordIdForAnchor(items, CHRONICLE_ACTION_SECTION_ANCHOR_ID)).toBe(
			"trn_two",
		);
		expect(items.some((item) => item.anchorId === "chronicle-turn-trn_two")).toBe(true);
	});

	it("keeps distinct cycles for the same turn id and numbers the latest failed turn separately", () => {
		const turns = [
			{ id: "trn_plan_1", turnId: "generate_plan", root: "trn_plan_1" },
			{ id: "trn_plan_2", turnId: "generate_plan" },
			{ id: "trn_decision_1", turnId: "plan_decision", root: "trn_decision_1", shape: "pill" },
			{ id: "trn_plan_3", turnId: "generate_plan", root: "trn_plan_2" },
			{ id: "trn_implement_1", turnId: "implement" },
			{ id: "trn_implement_2", turnId: "implement", root: "trn_implement_1" },
			{
				id: "trn_decision_2",
				turnId: "implementation_decision",
				root: "trn_decision_2",
				shape: "pill",
			},
			{ id: "trn_implement_3", turnId: "implement", root: "trn_implement_3", shape: "square" },
		] satisfies {
			id: string;
			turnId: string;
			root?: string;
			shape?: ChronicleProjectedTurnRailItem["shape"];
		}[];
		const { promptItem, timelineItems } = createProjection();
		const turnRailItems: ChronicleProjectedTurnRailItem[] = [];
		const clusters = turns.map(
			({ id, turnId, root, shape = "circle" }, index): ChronicleTurnClusterItem => {
				const createdAt = `2026-04-18T10:0${index}:00.000Z`;
				const isDecision = shape === "pill";
				const presentation = isDecision ? "operator_decision" : "llm_turn";
				const common = {
					anchorId: `chronicle-turn-${id}`,
					turnRecordId: id,
					turnId,
					title: isDecision ? "Request Revision" : formatTurnId(turnId),
					createdAt,
				};
				if (root) {
					turnRailItems.push({
						...common,
						retryLineageRootTurnRecordId: root,
						status: "completed",
						shape,
						presentation,
						hierarchy: isDecision ? "secondary" : "primary",
						kindLabel: isDecision ? "Operator decision" : "LLM turn",
					});
				}
				return {
					...common,
					kind: "turn_cluster",
					chronologyAt: createdAt,
					turnPresentation: presentation,
					sections: [],
					modelProfileId: null,
					usage: null,
					triggeringInput: null,
					piInput: null,
					facts: defaultTurnFacts,
				};
			},
		);
		const projection = {
			promptItem,
			turnRailItems,
			terminalRailItem: null,
			timelineItems: [timelineItems[0], ...clusters],
		};
		const items = buildChronicleSelectableItems({
			projection,
			pendingRailItem: {
				label: "Current turn",
				title: "Implement change",
				tone: "error_recovery",
				relatedTurnRecordId: "trn_implement_3",
			},
		});

		expect(
			items
				.filter((item) => item.kind === "turn" && item.tone === "llm_turn")
				.map((item) => ({ turnRecordId: item.turnRecordId, markerText: item.markerText })),
		).toEqual([
			{ turnRecordId: "trn_plan_1", markerText: "1" },
			{ turnRecordId: "trn_plan_3", markerText: "2" },
			{ turnRecordId: "trn_implement_2", markerText: "3" },
			{ turnRecordId: "trn_implement_3", markerText: "4" },
		]);
		expect(items.at(-1)).toMatchObject({
			kind: "turn",
			turnRecordId: "trn_implement_3",
			title: "Implement",
			markerText: "4",
			recoveryAnchorId: CHRONICLE_ACTION_SECTION_ANCHOR_ID,
		});
		expect(items.some((item) => item.kind === "action")).toBe(false);
	});
});

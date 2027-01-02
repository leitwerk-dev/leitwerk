import { ADMIN_ACTOR } from "@leitwerk-dev/domain";
import { compileProcess, type ProcessActionDefinition } from "@leitwerk-dev/process-sdk";
import { describe, expect, it, vi } from "vitest";
import { createExtensionHost } from "./extensions/extension-host.js";
import { planProcessAction } from "./process-action-planner.js";
import { buildProcessActionRegistry } from "./process-action-registry.js";
import { createProcessEngine } from "./process-engine/engine.js";
import { createProcessOperationCoordinator } from "./process-operation-coordinator.js";
import { createOwnedTestDeps } from "./test-helpers/owned-test-deps.js";
import { createTicketFixture, withActionOverrides } from "./test-helpers/process-fixtures.js";

const ticket = compileProcess(createTicketFixture());

function fixture(action: Partial<ProcessActionDefinition>, selectedTurnId = "plan_review") {
	const deps = createOwnedTestDeps();
	const process = deps.processes.create({
		processId: ticket.id,
		selectedTurnId,
		lifecycleStatus: "waiting",
		stateJson: JSON.stringify({
			semanticEntryRefs: { review: { entryId: "ent_review", turnRecordId: "trn_review" } },
		}),
	});
	const actionId = "plan_approved";
	const graph = withActionOverrides(ticket, [{ id: actionId, label: "Approve", ...action }]);
	const processGraphs = new Map([[ticket.id, graph]]);
	const processActionRegistry = buildProcessActionRegistry({ processes: processGraphs });
	function plan(requirePurePlan = false, nextTurnModelProfileId?: string | null) {
		return planProcessAction({
			processGraphs,
			processActionRegistry,
			process,
			projects: [],
			turnRecords: deps.turnRecords,
			actionId,
			actionInput: {},
			purpose: requirePurePlan ? "preview" : "execute",
			nextTurnModelProfileId,
			actor: ADMIN_ACTOR,
		});
	}
	return { deps, process, plan, processGraphs, processActionRegistry, actionId };
}

describe("planProcessAction", () => {
	it.each([
		false,
		true,
	])("uses the last planned transition without executing side effects (pure: %s)", async (pure) => {
		const execute = vi.fn(async () => {});
		const { deps, process, plan } = fixture({
			preview: { kind: "fixed_turn", turnId: "plan_review" },
			async plan(_input, ctx) {
				await ctx.transition({ turnId: "discarded" });
				ctx.applyLifecycleEffects?.({ processPatch: { planRevision: 1 } });
				ctx.applyLifecycleEffects?.({ processPatch: { planRevision: 2 } });
				await ctx.transition({ turnId: "implement", trigger: "plan_approved", state: {} });
			},
			execute,
		});
		expect(await plan(pure)).toMatchObject({
			ok: true,
			candidateProcess: { selectedTurnId: "implement", planRevision: 2, stateJson: "{}" },
		});
		expect(execute).not.toHaveBeenCalled();
		expect(deps.processes.getById(process.id)).toEqual(process);
		expect(deps.turnStarts.listByInstance(process.id)).toEqual([]);
	});

	it("queues the referenced review for the acting user only on commit, retaining the current turn", async () => {
		const { deps, process, plan, processGraphs, processActionRegistry, actionId } = fixture({
			async plan(_input, ctx) {
				const bodyMarkdown = ctx.readSemanticTurnResultMarkdown("review");
				if (!bodyMarkdown) throw new Error("Missing review");
				ctx.queueInput({
					source: "action_prompt",
					kind: "instruction",
					target: { semanticRef: "currentPrimaryPathLeaf" },
					bodyMarkdown,
				});
				ctx.emitEvent("plan_revision_requested", { message: bodyMarkdown });
			},
		});
		const review = "## Review\n\nTighten the rollout steps.";
		deps.turnRecords.create({
			id: "trn_review",
			instanceId: process.id,
			turnId: "review_plan",
			status: "succeeded",
			pathType: "root_branch",
			resultPiEntryId: "ent_review",
			turnResultMarkdown: review,
			endedAt: new Date().toISOString(),
		});
		const extensionHost = createExtensionHost();
		const requested = vi.fn();
		extensionHost.on("plan_revision_requested", requested);
		const engine = createProcessEngine({
			...deps,
			processGraphs,
			processOperations: createProcessOperationCoordinator(),
			getProcessActionRegistry: () => processActionRegistry,
			getSupervisor: () => undefined,
			extensionHost,
		});
		expect(await plan(true)).toMatchObject({
			ok: true,
			candidateProcess: { selectedTurnId: "plan_review" },
		});
		expect(deps.inputs.listByInstance(process.id)).toEqual([]);
		expect(
			await engine.executeProcessAction(process.id, actionId, {}, { actor: ADMIN_ACTOR }),
		).toMatchObject({ ok: true });
		expect(deps.inputs.listByInstance(process.id)).toMatchObject([
			{
				source: "action_prompt",
				kind: "instruction",
				target: { semanticRef: "currentPrimaryPathLeaf" },
				bodyMarkdown: review,
				actor: ADMIN_ACTOR,
			},
		]);
		expect(requested).toHaveBeenCalledExactlyOnceWith({ instanceId: process.id, message: review });
		expect(deps.events.listByInstanceEventTypes(process.id, ["plan_revision_requested"])).toEqual(
			[],
		);
	});

	it("rejects a semantic reference to a missing turn record", async () => {
		const { plan } = fixture({
			async plan(_input, ctx) {
				ctx.readSemanticTurnResultMarkdown("review");
			},
		});
		expect(await plan()).toMatchObject({
			ok: false,
			code: "action_failed",
			error: expect.stringContaining("references missing turn record"),
		});
	});

	it("rejects an action from a different turn before invoking its planner", async () => {
		const hook = vi.fn(async () => {});
		const { plan } = fixture({ plan: hook }, "generate_plan");
		expect(await plan()).toMatchObject({ ok: false, code: "action_not_visible" });
		expect(hook).not.toHaveBeenCalled();
	});

	it("permits execute-only side effects exclusively for immediate actions", async () => {
		const execute = vi.fn(async () => {});
		const { plan } = fixture({ executionMode: "side_effect", execute });
		expect(await plan(true)).toMatchObject({
			ok: false,
			code: "action_failed",
			error: expect.stringContaining("pure plan"),
		});
		for (const override of ["profile", null])
			expect(await plan(false, override)).toMatchObject({ ok: false, code: "action_failed" });
		expect(execute).not.toHaveBeenCalled();
		expect(await plan()).toMatchObject({ ok: true });
		expect(execute).toHaveBeenCalledOnce();
	});
});

import { createRepositoryChangeProcess } from "@leitwerk-dev/coding";
import {
	createRepositoryChangePublication,
	patchPublicationState,
	readPublicationState,
} from "@leitwerk-dev/coding/repository-change-publication";
import type { RepositoryChangeState } from "@leitwerk-dev/coding/repository-change-state";
import { createTestProcessInstance } from "@leitwerk-dev/extension-runtime/testing";
import { bindExternalWrites } from "@leitwerk-dev/external-writes/internal";
import {
	type CurrentTurnFailureEvidence,
	createCapabilityAccessor,
} from "@leitwerk-dev/process-sdk";
import { createInMemoryExternalWriteLog, createToolCollector } from "@leitwerk-dev/test-support";
import { describe, expect, it } from "vitest";
import type { GitLabDeliveryObservation } from "./external.js";
import {
	type GitLabMaintainedProcess,
	type GitLabMaintenance,
	type GitLabMaintenanceContext,
	gitlabMaintenance,
} from "./maintenance.js";
import { mr } from "./merge-request.test-fixture.js";
import { createGitLabPublicationAdapter, type GitLabPublicationParams } from "./publication.js";

function fixture({
	cycles = 1,
	projectKey = "repo",
}: {
	cycles?: number;
	projectKey?: "repo" | "repo_1" | "repo_2";
} = {}) {
	const namespace = "testPublication";
	const coordinated = projectKey !== "repo";
	const projectId = projectKey === "repo_2" ? 8 : 7;
	const selectedNamespace = coordinated ? `${namespace}:${projectKey}` : namespace;
	const otherKey = projectKey === "repo_1" ? "repo_2" : "repo_1";
	const adapter = createGitLabPublicationAdapter<GitLabPublicationParams>([], namespace);
	if (coordinated)
		adapter.repositories = (params) =>
			["repo_1", "repo_2"].map((key, index) => ({
				key,
				params: { ...params, projectId: 7 + index },
			}));
	const { process } = createRepositoryChangeProcess<GitLabPublicationParams>({
		processId: "test_change",
		displayName: "Test change",
		paramsCodec: {
			parse: (value) => value as GitLabPublicationParams,
			serialize: (value) => value,
		},
		publication: createRepositoryChangePublication(adapter),
	});
	type Policy = GitLabMaintainedProcess<GitLabPublicationParams, RepositoryChangeState>;
	const policies: Policy[] = [];
	const maintenance: GitLabMaintenance = {
		register: (policy) => policies.push(policy as unknown as Policy),
		assertOwnership: async () => {},
		ownsProcess: (id) => policies.some((policy) => policy.processId === id),
	};
	const capabilities = createCapabilityAccessor([{ token: gitlabMaintenance, value: maintenance }]);
	adapter.maintenance?.register({ ...createToolCollector().api, ...capabilities }, process);
	const policy = policies[0];
	if (!policy) throw new Error("Publication maintenance was not registered");
	const binding = { projectKey, profile: "team", projectId, iid: 1 };
	const params: GitLabPublicationParams = {
		owner: "team",
		repo: "repository",
		workBranch: mr.source_branch,
		baseBranch: "main",
		gitlabProfile: "team",
		projectId: 7,
		origin: "ui",
	};
	let state = patchPublicationState(process.stateCodec.parse({}), selectedNamespace, {
		headSha: "head",
		prNumber: 1,
		prUrl: mr.web_url,
		ciRecoveryCycles: cycles,
		pipeline: { id: 10, number: 10, project_id: projectId, sha: "head", status: "failed" },
		delivery: { stage: "awaiting", issueLinked: true },
	});
	if (coordinated)
		state = patchPublicationState(state, `${namespace}:${otherKey}`, {
			headSha: "other-head",
			prNumber: 2,
			ciRecoveryCycles: 2,
			conversationCursor: 100,
			feedbackIds: [{ kind: "inline", id: 101, discussionId: "pending-review" }],
			delivery: { stage: "awaiting" },
		});
	const context: GitLabMaintenanceContext<GitLabPublicationParams, RepositoryChangeState> = {
		process: createTestProcessInstance({
			processId: process.id,
			selectedTurnId: "deliver_change",
			lifecycleStatus: "waiting",
			currentExecution: null,
		}),
		projects: [],
		params,
		state,
		now: 0,
		signal: new AbortController().signal,
		externalWrites: bindExternalWrites(createInMemoryExternalWriteLog(), "process"),
		async callIntegrationTool() {
			throw new Error("Routing must not perform external writes");
		},
	};
	const pipeline = {
		id: 10,
		project_id: projectId,
		sha: "head",
		status: "failed",
		ref: mr.source_branch,
		web_url: "https://forge.test/a/-/pipelines/10",
	};
	const observation: GitLabDeliveryObservation = {
		mr: {
			...mr,
			project_id: projectId,
			source_project_id: projectId,
			target_project_id: projectId,
		},
		pipeline,
	};
	return {
		pipeline,
		observation,
		otherPublication: () => readPublicationState(state, `${namespace}:${otherKey}`),
		setRepairPending(repairPending: boolean) {
			state = patchPublicationState(state, selectedNamespace, {
				repairPending,
				repairReason: "ci",
			});
		},
		observe(observed: GitLabDeliveryObservation) {
			const decision = policy.observe({ ...context, state }, binding, observed);
			state = decision.state;
			return {
				action: decision.action,
				publication: readPublicationState(state, selectedNamespace),
				selectedRepository: policy.currentBinding?.({ ...context, state }),
			};
		},
		recoverParked(
			observed: GitLabDeliveryObservation,
			failure: Partial<CurrentTurnFailureEvidence> = {},
		) {
			const evidence: CurrentTurnFailureEvidence = {
				startRecordId: "tsr_1",
				turnRecordId: "trn_1",
				turnId: "repair_gitlab_pipeline",
				turnType: "llm",
				attempt: 1,
				errorSummary:
					"Turn 'repair_gitlab_pipeline' preparation failed: GitLab CI failure is no longer current for the bound merge request",
				errorClass: "infrastructure",
				failureCode: null,
				failureDetails: null,
				resultPiEntryId: null,
				prepared: false,
				modelStarted: false,
				...failure,
			};
			const recovery = policy.recoverParked?.(
				{
					...context,
					process: {
						...context.process,
						selectedTurnId: "repair_gitlab_pipeline",
						lifecycleStatus: "error",
						currentExecution: { kind: "worker_start", id: evidence.startRecordId },
					},
					state,
				},
				binding,
				observed,
				evidence,
			);
			if (recovery) state = recovery.state;
			return recovery
				? {
						reason: recovery.reason,
						publication: readPublicationState(state, selectedNamespace),
					}
				: null;
		},
	};
}

it("routes an observed running-to-failed retry of a handled pipeline to another CI repair", () => {
	const f = fixture();
	expect(f.observe(f.observation).action).toBeUndefined();
	expect(
		f.observe({ ...f.observation, pipeline: { ...f.pipeline, status: "running" } }),
	).toMatchObject({ action: undefined, publication: { ciRecoveryCycles: 1 } });
	expect(f.observe(f.observation)).toMatchObject({
		action: "maintenance_ci",
		publication: { ciRecoveryCycles: 2, pipeline: { number: 10, status: "failed" } },
	});
});

it("routes a distinct failed pipeline on the same revision to another CI repair", () => {
	const f = fixture();
	expect(f.observe(f.observation).action).toBeUndefined();
	expect(f.observe({ ...f.observation, pipeline: { ...f.pipeline, id: 11 } })).toMatchObject({
		action: "maintenance_ci",
		publication: { ciRecoveryCycles: 2, pipeline: { number: 11, status: "failed" } },
	});
});

describe.each(["repo_1", "repo_2"] as const)("coordinated CI budget for %s", (projectKey) => {
	it("routes feedback without spending CI budget or changing the other repository", () => {
		const f = fixture({ cycles: 2, projectKey });
		const other = structuredClone(f.otherPublication());
		expect(
			f.observe({
				...f.observation,
				feedback: [
					{
						id: 201,
						discussionId: "review",
						body: "Improve the documentation",
						author: "developer",
						createdAt: new Date(0).toISOString(),
					},
				],
			}),
		).toMatchObject({
			action: "maintenance_feedback",
			selectedRepository: projectKey,
			publication: {
				ciRecoveryCycles: 2,
				conversationCursor: 0,
				feedbackIds: [{ kind: "inline", id: 201, discussionId: "review" }],
			},
		});
		expect(f.otherPublication()).toEqual(other);
	});

	it.each([
		[0, 1, "maintenance_ci"],
		[1, 2, "maintenance_ci"],
		[2, 3, "maintenance_ci"],
		[3, 3, "maintenance_operator"],
	] as const)("routes a failure after %i repairs with budget %i to %s", (cycles, expectedCycles, action) => {
		const f = fixture({ cycles, projectKey });
		const other = structuredClone(f.otherPublication());
		expect(f.observe({ ...f.observation, pipeline: { ...f.pipeline, id: 11 } })).toMatchObject({
			action,
			selectedRepository: projectKey,
			publication: { ciRecoveryCycles: expectedCycles, headSha: "head" },
		});
		// Routing one repository cannot consume another's feedback or repair budget.
		expect(f.otherPublication()).toEqual(other);
	});
});

describe("parked superseded CI repair recovery", () => {
	it("recovers a legacy pre-model superseded attempt when the latest pipeline is green", () => {
		const f = fixture({ cycles: 2, projectKey: "repo_1" });
		f.setRepairPending(true);
		const other = structuredClone(f.otherPublication());

		const recovery = f.recoverParked({
			...f.observation,
			pipeline: { ...f.pipeline, id: 11, status: "success" },
		});
		expect(recovery).toMatchObject({
			publication: {
				repairPending: false,
				ciRecoveryCycles: 0,
				pipeline: { number: 11, status: "success" },
			},
		});
		expect(f.otherPublication()).toEqual(other);
		// Next observe on the green pipeline must not re-dispatch CI repair.
		expect(
			f.observe({ ...f.observation, pipeline: { ...f.pipeline, id: 11, status: "success" } })
				.action,
		).toBeUndefined();
	});

	it("recovers a typed preparation_superseded failure without matching error text and evaluates a newer failure once", () => {
		const f = fixture({ cycles: 1 });
		f.setRepairPending(true);

		const recovery = f.recoverParked(
			{ ...f.observation, pipeline: { ...f.pipeline, id: 11, status: "failed" } },
			{
				failureCode: "preparation_superseded",
				errorSummary: "arbitrary typed message",
			},
		);
		expect(recovery).toMatchObject({
			publication: {
				repairPending: false,
				ciRecoveryCycles: 0,
				pipeline: { number: 10, status: "failed" },
			},
		});

		// Normal watcher evaluates the replacement failure once under the refunded budget.
		expect(
			f.observe({ ...f.observation, pipeline: { ...f.pipeline, id: 11, status: "failed" } }),
		).toMatchObject({
			action: "maintenance_ci",
			publication: { ciRecoveryCycles: 1, pipeline: { number: 11, status: "failed" } },
		});
	});

	it("leaves the instance parked when the same failure is still current or preparation already completed", () => {
		const f = fixture({ cycles: 1 });
		f.setRepairPending(true);
		expect(f.recoverParked(f.observation)).toBeNull();
		expect(
			f.recoverParked(
				{ ...f.observation, pipeline: { ...f.pipeline, id: 11, status: "success" } },
				{ prepared: true },
			),
		).toBeNull();
		expect(
			f.recoverParked(
				{ ...f.observation, pipeline: { ...f.pipeline, id: 11, status: "success" } },
				{ modelStarted: true },
			),
		).toBeNull();
		expect(
			f.recoverParked(
				{ ...f.observation, pipeline: { ...f.pipeline, id: 11, status: "success" } },
				{
					errorSummary: "Turn 'repair_gitlab_pipeline' preparation failed: 503 Service Unavailable",
				},
			),
		).toBeNull();
	});
});

import type { CoreServerSetupDeps } from "@leitwerk-dev/process-sdk";
import { createTestServerSetupCapability } from "@leitwerk-dev/test-support";
import { expect, it, vi } from "vitest";
import {
	GitLabClient,
	type GitLabClientLike,
	type GitLabFeedback,
	type GitLabObservation,
} from "./client.js";
import { createGitLabProvider, GITLAB_MR_KIND, observationKey } from "./external.js";
import { mr } from "./merge-request.test-fixture.js";

it("ignored authors neither wake feedback nor delay human feedback across restart", async () => {
	let time = 10_000;
	const note = (id: number, username: string) => ({
		id,
		body: "Please adjust",
		author: { username },
		system: false,
		created_at: new Date(time).toISOString(),
	});
	const notes = [note(1, "sonarqube")];
	const observation: GitLabObservation = { mr, pipeline: null, targetHead: "target" };
	const armed = {
		id: "observe",
		instanceId: "process",
		resolved: {
			profile: "test",
			projectId: 7,
			iid: 1,
			afterKey: observationKey(observation),
			pollInterval: "1s",
			feedback: { afterId: 0, quietPeriodMs: 120_000 },
		},
	};
	const fire = vi.fn(async () => ({ ok: true }));
	const deps = createTestServerSetupCapability({
		externalSources: {
			listArmed: (kind: string) => (kind === GITLAB_MR_KIND ? [armed] : []),
			fire,
		},
	} as unknown as Partial<CoreServerSetupDeps>);
	const create = () => {
		const reader = new GitLabClient(
			{ baseUrl: "https://forge.test", token: "test", ignoredCommentUsers: ["sonarqube"] },
			{ fetch: async () => Response.json([{ id: "thread", notes }]) },
		);
		const client = {
			getMergeRequest: async () => mr,
			getBranch: async () => ({ commit: { id: "target" } }),
			listMergeRequestPipelines: async () => [],
			listBranchPipelines: async () => [],
			listMergeRequestFeedback: reader.listMergeRequestFeedback.bind(reader),
		} as unknown as GitLabClientLike;
		return createGitLabProvider(
			deps,
			{ profiles: () => ["test"], client: () => client },
			{ now: () => time },
		);
	};
	let provider = create();
	await provider.poll();
	time = 131_000;
	await provider.poll();
	expect(fire).not.toHaveBeenCalled();
	time = 132_000;
	notes.push(note(2, "reviewer"));
	await provider.poll();
	time = 251_000;
	notes.push(note(3, "SonarQube"));
	provider = create();
	await provider.poll();
	expect(fire).not.toHaveBeenCalled();
	time = 253_000;
	expect((await provider.poll()).errors).toEqual([]);
	expect(fire).toHaveBeenCalledTimes(1);
	expect(fire).toHaveBeenLastCalledWith(
		expect.objectContaining({ mergeKey: expect.stringContaining(":2") }),
	);
	armed.resolved.feedback.afterId = 2;
	provider = create();
	time += 121_000;
	await provider.poll();
	expect(fire).toHaveBeenCalledTimes(1);
});

it("debounces comments on unchanged green CI, resets for new arrivals and resumes after restart", async () => {
	let time = 10_000;
	const notes: GitLabFeedback[] = [
		{
			id: 1,
			discussionId: "thread",
			body: "Please adjust",
			author: "alice",
			createdAt: new Date(time).toISOString(),
		},
	];
	const observation: GitLabObservation = {
		mr: {
			...mr,
			source_branch: "upgrade",
			web_url: "https://forge.test/mr/1",
		},
		targetHead: "target",
		pipeline: {
			id: 1,
			project_id: 7,
			sha: "head",
			ref: "upgrade",
			status: "success",
			web_url: "https://forge.test/pipelines/1",
		},
	};
	const armed = {
		id: "observe",
		instanceId: "process",
		resolved: {
			profile: "test",
			projectId: 7,
			iid: 1,
			afterKey: observationKey(observation),
			pollInterval: "1s",
			feedback: { afterId: 0, quietPeriodMs: 120_000 },
		},
	};
	const fire = vi.fn(async () => ({ ok: true }));
	const deps = createTestServerSetupCapability({
		externalSources: {
			listArmed: (kind: string) => (kind === GITLAB_MR_KIND ? [armed] : []),
			fire,
		},
	} as unknown as Partial<CoreServerSetupDeps>);
	const client = {
		getMergeRequest: async () => observation.mr,
		getBranch: async () => ({ commit: { id: observation.targetHead } }),
		listMergeRequestPipelines: async () => [observation.pipeline],
		getPipeline: async () => observation.pipeline,
		listMergeRequestFeedback: async () => structuredClone(notes),
	} as unknown as GitLabClientLike;
	const create = () =>
		createGitLabProvider(
			deps,
			{ profiles: () => ["test"], client: () => client },
			{ now: () => time },
		);
	let provider = create();
	expect((await provider.poll()).errors).toEqual([]);
	expect(fire).not.toHaveBeenCalled();
	time = 100_000;
	notes.push({
		discussionId: "thread",
		body: "And this",
		author: "alice",
		id: 2,
		createdAt: new Date(time).toISOString(),
		path: "settings.gradle.kts",
		line: 1,
	});
	await provider.poll();
	provider = create();
	time = 219_999;
	await provider.poll();
	expect(fire).not.toHaveBeenCalled();
	time = 221_000;
	await provider.poll();
	expect(fire).toHaveBeenCalledTimes(1);
	expect(fire).toHaveBeenLastCalledWith(
		expect.objectContaining({
			mergeKey: expect.stringContaining(":1,2"),
			event: expect.objectContaining({
				observationKey: expect.any(String),
				feedback: expect.arrayContaining([
					expect.objectContaining({ id: 1 }),
					expect.objectContaining({ id: 2 }),
				]),
			}),
		}),
	);
	armed.resolved.feedback.afterId = 2;
	provider = create();
	time += 121_000;
	await provider.poll();
	expect(fire).toHaveBeenCalledTimes(1);
	// Mergeability and target changes wake the same idle process even with unchanged green CI.
	for (const change of [
		() => {
			observation.mr.detailed_merge_status = "conflict";
		},
		() => {
			observation.mr.has_conflicts = true;
		},
		() => {
			observation.targetHead = "new-target";
		},
		() => {
			observation.mr.target_branch = "release";
		},
		() => {
			observation.mr.detailed_merge_status = "need_rebase";
		},
	]) {
		armed.resolved.afterKey = observationKey(observation);
		change();
		provider = create();
		time += 30_000;
		fire.mockClear();
		await provider.poll();
		expect(fire).toHaveBeenCalledTimes(1);
	}
});

it.each([
	"generation",
	"binding",
] as const)("rejects a superseded %s after provider I/O", async (change) => {
	let live = {
		id: "observe",
		instanceId: "process",
		generation: "one",
		resolved: { profile: "test", projectId: 7, iid: 1 },
	};
	const fire = vi.fn(async () => ({ ok: true }));
	const observe = vi.fn(async () => ({ ok: true }));
	const deps = createTestServerSetupCapability({
		externalSources: {
			listArmed: (kind: string) => (kind === GITLAB_MR_KIND ? [live] : []),
			fire,
			observe,
		},
	} as unknown as Partial<CoreServerSetupDeps>);
	const client = {
		getMergeRequest: async () => {
			live =
				change === "generation"
					? { ...live, generation: "two" }
					: { ...live, resolved: { ...live.resolved, profile: "other" } };
			return { ...mr, state: "merged" };
		},
	} as unknown as GitLabClientLike;
	const provider = createGitLabProvider(deps, { profiles: () => ["test"], client: () => client });
	expect((await provider.poll()).errors).toEqual([]);
	expect(fire).not.toHaveBeenCalled();
	expect(observe).not.toHaveBeenCalled();
});

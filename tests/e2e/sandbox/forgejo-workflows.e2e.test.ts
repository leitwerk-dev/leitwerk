import { waitForValue } from "@leitwerk-dev/test-support/integration";
import { expect } from "vitest";
import {
	control,
	deliveryKinds,
	publish,
	remote,
	repo,
	revised,
	source,
	subscriptions,
	test,
} from "../../../sandbox/testing/forgejo-fixture.js";

test("a feedback-only reply never substitutes for repairing a failed notebook check", async ({
	f,
}) => {
	const id = await f.launch("forgejo-feedback-no-change");
	const pr = await publish(f, id);
	await f.restart();
	await waitForValue(
		() => subscriptions(f, id).map((s) => s.kind),
		(kinds) => deliveryKinds.every((k) => kinds.includes(k)),
		12000,
	);
	await control(f, "feedback");
	await f.post("/__local/poll");
	await f.post("/__local/poll");
	await f.waitForProcess(id, () => repo(f).replies?.length === 1, "review reply");
	await f.wait(id, "deliver_change");
	expect(remote(f, id).headSha).toBe(pr.head.sha);
	const failed = await control(f, "pipeline");
	expect(failed.result.status).toBe("failure");
	await revised(f, id, pr.head.sha);
	const diff = await f.context.app.inject(
		`/__local/providers/diff/${repo(f).repository.id}/${pr.number}`,
	);
	expect(diff.json().diff).toContain("+pass");
	const turns = f.context.deps.turnRecords.listByInstance(id);
	expect(turns.find((t) => t.turnId === "simplify_implementation")?.turnResultMarkdown).toContain(
		"notes.txt",
	);
	expect(turns.find((t) => t.turnId === "apply_simplification")?.turnResultMarkdown).toMatch(
		/whitespace|diff --check/i,
	);
}, 60000);

test("source discovery is durable and merge finalizes the issue once", async ({ f }) => {
	const { id, issue } = await source(f);
	const pr = await publish(f, id);
	const diff = await f.context.app.inject(
		`/__local/providers/diff/${repo(f).repository.id}/${pr.number}`,
	);
	expect(diff.statusCode).toBe(200);
	expect(diff.json().diff).toContain("Weekly review");
	await f.post("/__local/poll");
	expect(f.context.deps.processes.listAll()).toHaveLength(1);
	const merged = await control(f, "merge", { requestId: "source-merge-once" });
	await f.wait(id, null, "completed");
	expect(repo(f).issues[0]).toMatchObject({
		state: "closed",
		labels: [expect.objectContaining({ name: "leitwerk-done" })],
	});
	expect(repo(f).comments[issue.number]).toHaveLength(2);
	await f.restart();
	const replay = await control(f, "merge", { requestId: "source-merge-once" });
	expect(replay.result).toEqual(merged.result);
	expect(replay.result).toBeDefined();
	expect(repo(f).comments[issue.number]).toHaveLength(2);
}, 60000);

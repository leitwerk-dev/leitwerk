import { expect, it } from "vitest";
import { gitlabIssueWatcherSource } from "./issue-watcher.js";

const config = {
	enabled: true,
	profile: "team",
	projects: { include: ["team/service"] },
	labels: { trigger: "use-leitwerk", done: "leitwerk-done", plan: "use-leitwerk-plan" },
};

it("accepts a distinct optional GitLab plan-review label", () => {
	expect(gitlabIssueWatcherSource.parseConfig(config).config.labels).toEqual({
		trigger: "use-leitwerk",
		done: "leitwerk-done",
		plan: "use-leitwerk-plan",
	});
});

it("rejects plan labels that collide with trigger or done labels", () => {
	expect(() =>
		gitlabIssueWatcherSource.parseConfig({
			...config,
			labels: { ...config.labels, plan: config.labels.trigger },
		}),
	).toThrow("GitLab trigger/done labels must be distinct");
});

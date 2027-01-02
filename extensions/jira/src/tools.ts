import { createHash } from "node:crypto";
import { projectParameters, type ServerExtensionAPI, stringArg } from "@leitwerk-dev/process-sdk";
import { jiraTriggerLabel } from "./client.js";
import type { JiraIntegration } from "./index.js";
import { jiraToMarkdown } from "./markdown.js";
import { registerJiraWorkflowTools, resolveJiraSourceClient } from "./workflow-tools.js";

/** @internal */
export function registerJiraTools(api: ServerExtensionAPI, integration: JiraIntegration) {
	for (const name of [
		"jira_get_source_issue",
		"jira_get_issue",
		"jira_comment",
		"jira_finalize_source_issue",
	] as const)
		api.tool<Record<string, unknown>>({
			name,
			...(name === "jira_get_source_issue" || name === "jira_get_issue"
				? { executionMode: "parallel" as const }
				: {}),
			description:
				name === "jira_get_source_issue" || name === "jira_get_issue"
					? name === "jira_get_source_issue"
						? "Read the launch-pinned Jira source issue. Use descriptionMarkdown for its converted Markdown description; fields.description retains the original Jira wiki markup."
						: "Read a Jira issue by key or ID using the current process project's bound Jira profile. Use descriptionMarkdown for converted Markdown; fields.description retains Jira wiki markup."
					: "Reconcile the launch-pinned Jira source issue",
			parameters:
				name === "jira_get_source_issue"
					? projectParameters()
					: name === "jira_get_issue"
						? projectParameters({ issueKey: { type: "string" } })
						: projectParameters({
								body: { type: "string" },
								writeKey: { type: "string" },
								done: { type: "boolean" },
							}),
			async execute(ctx, args) {
				const { binding, client, id } = resolveJiraSourceClient(ctx, integration);
				if (name === "jira_get_source_issue" || name === "jira_get_issue") {
					const issue = await client.getIssue(
						name === "jira_get_source_issue" ? id : stringArg(args, "issueKey"),
						ctx.signal,
					);
					return { ...issue, descriptionMarkdown: jiraToMarkdown(issue.fields.description) };
				}
				const digest = createHash("sha256")
					.update(JSON.stringify([client.baseUrl, id, ctx.process.id, stringArg(args, "writeKey")]))
					.digest("hex");
				if (name === "jira_comment") {
					const marker = `{noformat}leitwerk:${digest}{noformat}`;
					return ctx.externalWrites.ensure(
						{ writeType: name, dedupKey: digest },
						{
							reconcile: async () =>
								(await client.listComments(id)).find((comment) => comment.body.includes(marker)) ??
								null,
							execute: () => client.addComment(id, `${stringArg(args, "body")}\n\n${marker}`),
							toMetadata: (comment) => ({ commentId: comment.id }),
						},
					);
				}
				const done = args.done === true;
				const triggerLabel = jiraTriggerLabel(binding.triggerLabel);
				return ctx.externalWrites.ensure(
					{ writeType: name, dedupKey: digest },
					{
						reconcile: async () => {
							const issue = await client.getIssue(id);
							return !issue.fields.labels.includes(triggerLabel) &&
								(!done || issue.fields.labels.includes("leitwerk-done"))
								? { issueId: id, done }
								: null;
						},
						execute: async () => {
							await client.updateLabels(id, [triggerLabel], done ? ["leitwerk-done"] : []);
							return { issueId: id, done };
						},
						toMetadata: (result) => result,
					},
				);
			},
		});
	registerJiraWorkflowTools(api, integration);
}

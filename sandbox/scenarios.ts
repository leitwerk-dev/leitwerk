import { writeFileSync } from "node:fs";
import path from "node:path";
import type { SandboxInput, SandboxScenario } from "@leitwerk-dev/dev-sandbox";
import { assertSandboxPath } from "@leitwerk-dev/dev-sandbox/storage";
import type { TicketCreationDestinationSummary } from "@leitwerk-dev/process-sdk";
import type { AppContext } from "@leitwerk-dev/server";
import {
	StubPiTreeHandleFactory,
	type StubToolCallScriptCall,
	type StubToolCallScriptResolver,
} from "@leitwerk-dev/test-support/worker-testing";
import type { Notebook, ScenarioProgress } from "./notebook.js";
import {
	type SandboxRepositoryChangeParams,
	sandboxRepositoryChangeProcessId,
} from "./repository-change-process.js";
import {
	gardenLog,
	notebookReview,
	quotedNote,
	reviewerNote,
	scriptedTools,
} from "./scripted-turns.js";

export const notebookDestinations = [
	{ id: "garden", displayName: "Garden notebook" },
	{ id: "workshop", displayName: "Workshop notebook" },
];

function choice(question: string, destinations: readonly TicketCreationDestinationSummary[]) {
	const options = destinations.map(({ displayName, description }, i) => ({
		label: i === 0 ? `${displayName} (Recommended)` : displayName,
		details: description ?? (i === 0 ? "Keep the weekly notes together." : `Use ${displayName}.`),
	}));
	return {
		args: { questions: [{ question, selection: "single", options }] },
		answer(result: unknown) {
			// Single-choice answers start with the option label, followed by any comments.
			const first = (result as { answers?: string[] })?.answers?.[0]
				?.split("\n")[0]
				?.trim()
				.toLowerCase();
			const selected = destinations.filter((item, index) =>
				[options[index].label, item.displayName, item.id].some(
					(value) => value.toLowerCase() === first,
				),
			);
			if (selected.length !== 1)
				throw new Error(
					"Choose one of the offered destinations to continue the scripted scenario.",
				);
			return selected[0];
		},
	};
}

const ticketFields: Record<string, readonly [string, string]> = {
	local_create_ticket: ["title", "body"],
	forgejo_create_issue: ["title", "body"],
	github_create_issue: ["title", "body"],
	gitlab_create_issue: ["title", "description"],
	jira_create_issue: ["summary", "description"],
};

function ticketScript(
	paramsJson: string | null,
	progress: ScenarioProgress,
	save: () => void,
	call: ReturnType<typeof scriptedTools>,
) {
	const {
		toolName,
		ticketDestination,
		ticketDestinations = [],
	} = JSON.parse(paramsJson ?? "{}") as {
		toolName: string;
		ticketDestination?: { summary: TicketCreationDestinationSummary };
		ticketDestinations?: TicketCreationDestinationSummary[];
	};
	if (!Object.hasOwn(ticketFields, toolName))
		throw new Error(`Unsupported scripted ticket tool '${toolName}'`);
	if (!ticketDestination && !ticketDestinations.length)
		throw new Error("No ticket destination is available");
	const [titleKey, bodyKey] = ticketFields[toolName];
	const draft = (destination: TicketCreationDestinationSummary) => {
		progress.destinationId = destination.id;
		save();
		return call(toolName, {
			[titleKey]: `Document the weekly review for ${destination.displayName}`,
			[bodyKey]: `Update notes.txt with the weekly review and any follow-up work for ${destination.displayName}.`,
			...(!ticketDestination && { destinationId: destination.id }),
		});
	};
	const known =
		ticketDestination?.summary ??
		ticketDestinations.find((d) => d.id === progress.destinationId) ??
		(ticketDestinations.length === 1 ? ticketDestinations[0] : undefined);
	const destination = choice("Which destination should receive this ticket?", ticketDestinations);
	return {
		calls: [known ? draft(known) : call("ask_questions", destination.args)],
		thinkingChunks: ["Confirm the destination and request approval before writing the ticket.\n"],
		afterToolResult(call: StubToolCallScriptCall, result: unknown) {
			if (call.toolName === "ask_questions") return draft(destination.answer(result));
			if (
				call.toolName === toolName &&
				result &&
				typeof result === "object" &&
				"code" in result &&
				result.code === "operator_feedback"
			)
				return {
					...call,
					args: {
						...call.args,
						[titleKey]: `Revised: ${call.args[titleKey]}`,
						[bodyKey]: `${call.args[bodyKey]}\n\n${"feedback" in result ? result.feedback : ""}`,
					},
				};
		},
	};
}

export const scenarioDescriptions = {
	"repository-change": "Plan, implement, commit and publish a notebook change.",
	ticket: "Create a ticket from a durable plan result, then approve its draft.",
	question: "Answer a notebook question before reviewing the plan.",
	"long-message": "Inspect a long Markdown plan and its recorded reasoning.",
	streaming: "Watch the model stream its observations before saving a plan.",
	failure: "Retry a failed planning turn through the ordinary process UI.",
	"turn-rail":
		"Request three plan revisions with notes and answer the question on planning pass four.",
	startup: "Inspect seven seconds of connection delay followed by worker preparation.",
	"startup-cold": "Inspect a slower cold start, or cancel before the worker connects.",
};

const notebookTitles: Record<keyof typeof scenarioDescriptions, string> = {
	"repository-change": "Update the weekly garden notes",
	ticket: "Prepare a follow-up ticket for the weekly review",
	question: "Choose a notebook for the weekly review",
	"long-message": "Review the garden observation log",
	streaming: "Collect observations for the garden notebook",
	failure: "Record this week’s planting and watering notes",
	"turn-rail": "Revise the weekly notebook entry",
	startup: "Prepare the garden workspace",
	"startup-cold": "Start a new workspace for the garden review",
};

export function notebookScenarios(
	notebook: Notebook,
	mode: SandboxInput["mode"],
): SandboxScenario<SandboxRepositoryChangeParams>[] {
	return Object.entries(scenarioDescriptions)
		.filter(([name]) => mode === "scripted" || name === "repository-change" || name === "ticket")
		.map(([name, description]) => ({
			name,
			description,
			...(name === "startup"
				? { startupDelays: { connectMs: 7000, prepareMs: 1000 } }
				: name === "startup-cold"
					? { startupDelays: { connectMs: 10800, prepareMs: 1000 } }
					: {}),
			launch: (_input, workBranch) => ({
				processId: sandboxRepositoryChangeProcessId,
				title: notebookTitles[name as keyof typeof notebookTitles],
				params: {
					repoLocator: notebook.repository,
					baseBranch: "main",
					workBranch,
					prompt:
						name === "turn-rail" || name === "question"
							? "Document a weekly review in notes.txt for the chosen notebook."
							: "Document the weekly garden review in notes.txt.",
				},
				projects: [
					{ key: "repo", repoLocator: notebook.repository, baseBranch: "main", workBranch },
				],
			}),
		}));
}

export function notebookScriptResolver(
	notebook: Notebook,
	context: () => AppContext,
): StubToolCallScriptResolver {
	const resolve: StubToolCallScriptResolver = (input) => {
		const process = input.instanceId ? context().deps.processes.getById(input.instanceId) : null;
		if (!process) throw new Error("Unknown scripted process");
		notebook.state.scenarios[process.id] ??= {
			name: process.externalId?.split(":")[1] ?? "ticket",
			step: 0,
		};
		const progress = notebook.state.scenarios[process.id];
		progress.step++;
		notebook.save();
		const call = scriptedTools(input);
		const response = (calls: StubToolCallScriptCall[]) => ({
			calls,
			thinkingChunks: [
				"Use the chosen notebook. Plan approval starts implementation and automatic publication. Ticket drafts require separate approval.\n",
			],
		});
		const markdown = (markdown: string) => response([call("markdown_result", { markdown })]);
		if (
			process.processId === "ticket_creation_process" &&
			process.selectedTurnId === "create_ticket"
		) {
			return ticketScript(process.paramsJson, progress, () => notebook.save(), call);
		}
		if (process.processId !== sandboxRepositoryChangeProcessId)
			throw new Error(
				`Unsupported scripted process or turn: ${process.processId}/${process.selectedTurnId}`,
			);
		if (progress.name === "failure" && progress.step === 1)
			throw new Error("Scripted turn failure. Retry from the ordinary process UI.");
		const topic = progress.destinationId === "workshop" ? "workshop" : "garden";
		const revision = reviewerNote(context(), process.id);
		const notes = (subject: string) => {
			const review =
				subject === "workshop"
					? "Weekly workshop review: record tool maintenance and supplies."
					: "Weekly review: record planting dates and watering observations.";
			return review + revision;
		};
		if (process.selectedTurnId === "generate_plan") {
			const planFor = (subject: string) =>
				call("plan_saved", {
					markdown: [
						`## Plan ${process.planRevision + 1} · ${subject === "workshop" ? "Workshop" : "Garden"} notebook`,
						"Update notes.txt on the work branch with this entry.",
						quotedNote(notes(subject)),
						"Check the diff for whitespace errors, commit the entry and publish the branch.",
						...(progress.name === "long-message"
							? [
									"### Observation log for the review",
									gardenLog()
										.map((entry) => `- ${entry}`)
										.join("\n"),
								]
							: []),
					].join("\n\n"),
					summary: `Document the weekly ${subject} review`,
					acceptanceCriteria: [`notes.txt documents the weekly ${subject} review`],
				});
			if (
				!progress.destinationId &&
				((progress.name === "question" && process.planRevision === 0) ||
					(progress.name === "turn-rail" && process.planRevision === 3))
			) {
				const notebookChoice = choice("Which notebook should we update?", notebookDestinations);
				return {
					...response([call("ask_questions", notebookChoice.args)]),
					afterToolResult(call: StubToolCallScriptCall, result: unknown) {
						if (call.toolName !== "ask_questions") return;
						progress.destinationId = notebookChoice.answer(result).id;
						notebook.save();
						return planFor(progress.destinationId);
					},
				};
			}
			const plan = planFor(topic);
			if (["streaming", "startup", "startup-cold"].includes(progress.name))
				return {
					...response([plan]),
					textChunks: gardenLog().map((entry) => `${entry}\n`),
					chunkDelayMs: 200,
				};
			return response([plan]);
		}
		if (process.selectedTurnId === "implement") {
			if (!input.workspaceRoot) throw new Error("Scripted workspace is missing");
			const directory = path.join(input.workspaceRoot, "repo");
			notebook.git(directory, ["config", "user.name", "Sandbox Developer"]);
			notebook.git(directory, ["config", "user.email", "developer@sandbox.invalid"]);
			assertSandboxPath(notebook.directory, path.join(directory, "notes.txt"));
			writeFileSync(path.join(directory, "notes.txt"), `${notes(topic)}\n`);
			return response([
				call("implementation_ready", {
					markdown: `Updated notes.txt in the ${topic} notebook.\n\n${quotedNote(notes(topic))}`,
				}),
			]);
		}
		return markdown(
			notebookReview(process.selectedTurnId, topic, () => {
				if (!input.workspaceRoot) throw new Error("Scripted workspace is missing");
				const directory = path.join(input.workspaceRoot, "repo");
				notebook.git(directory, ["diff", "--check"]);
				notebook.git(directory, ["diff", "--cached", "--check"]);
			}),
		);
	};
	return resolve;
}

export function notebookScripts(notebook: Notebook, context: () => AppContext) {
	return new StubPiTreeHandleFactory({
		recordSessionTrace: true,
		toolCallScriptResolver: notebookScriptResolver(notebook, context),
	});
}

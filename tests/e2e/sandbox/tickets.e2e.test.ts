import type { ProcessesListResponseBody } from "@leitwerk-dev/protocol/http-contracts";
import { waitForValue } from "@leitwerk-dev/test-support/integration";
import { expect, test as plainTest } from "vitest";
import { type Fixture, fixture, test } from "../../../sandbox/testing/fixture.js";
import ticketComposition from "../../../sandbox/ticket-composition.js";

async function ticketFromPlan(f: Fixture, parentId: string, toolName: string) {
	const plan = f.context.deps.turnRecords.listByInstance(parentId)[0];
	const key = crypto.randomUUID();
	const launch = async () => {
		const response = await f.context.app.inject({
			method: "POST",
			url: `/api/processes/${parentId}/ticket-creation`,
			headers: { "idempotency-key": key },
			payload: {
				toolName,
				artifact: { kind: "turn_result", turnRecordId: plan.id },
				focus: { kind: "whole_result" },
				additionalInstructions: "Clarify the destination before drafting.",
			},
		});
		expect(response.statusCode, response.body).toBe(200);
		return response.json<{ childInstanceId: string }>().childInstanceId;
	};
	const id = await launch();
	const path = `/api/processes/${id}/tool-approval-requests`;
	return {
		id,
		replay: launch,
		approval: () =>
			waitForValue(() => f.context.deps.toolApprovalGate.listOpen(id)[0], Boolean, 12000),
		respond: (request: string, body: Record<string, unknown>) => f.post(`${path}/${request}`, body),
	};
}

test("a clarified ticket keeps the selected notebook through feedback, response loss and replay", async ({
	f,
}) => {
	const parent = await f.launch("ticket");
	await f.wait(parent, "plan_decision");
	await f.post("/__local/lost-response", { enabled: true });
	const ticket = await ticketFromPlan(f, parent, "local_create_ticket");
	const question = await f.question(ticket.id);
	expect(question.questions[0].options[1].label).toContain("Workshop");
	await f.answer(question, 1);
	const first = await ticket.approval();
	expect(first.destination?.id).toBe("workshop");
	expect(first.arguments.title).toMatch(/workshop/i);
	await ticket.respond(first.id, { action: "feedback", feedback: "Include the supplies list." });
	const revised = await ticket.approval();
	expect(revised.destination?.id).toBe("workshop");
	expect(revised.arguments.body).toContain("supplies list");
	expect((await f.controlState()).tickets).toEqual([]);
	await ticket.respond(revised.id, { action: "accept" });
	await f.wait(ticket.id, null, "completed");
	expect(await ticket.replay()).toBe(ticket.id);
	const link = f.context.deps.processes.getById(ticket.id)?.externalUrl;
	expect(link).toBe(`${f.url}/__local/tickets/1`);
	expect((await f.controlState()).tickets).toMatchObject([
		{ destinationId: "workshop", url: link },
	]);
	expect(await (await fetch(String(link))).text()).toContain("supplies list");
}, 60000);

plainTest(
	"ticket controls show the four providers' approved receipts on the current listener",
	async ({ onTestFinished }) => {
		const f = await fixture(onTestFinished, ticketComposition);
		const parent = await f.launch("ticket");
		await f.wait(parent, "plan_decision");
		const links = [];
		for (const provider of ["forgejo", "github", "gitlab", "jira"]) {
			const ticket = await ticketFromPlan(f, parent, `${provider}_create_issue`);
			const request = await ticket.approval();
			const title = request.arguments.title ?? request.arguments.summary;
			expect(request.destination?.displayName).toMatch(/garden/i);
			expect(title).toContain(request.destination?.displayName);
			await ticket.respond(request.id, { action: "accept" });
			const process = await f.wait(ticket.id, null, "completed");
			if (!process.externalUrl) throw new Error(`Missing ${provider} receipt`);
			expect(new URL(process.externalUrl).origin).toBe(f.url);
			const response = await fetch(process.externalUrl);
			expect(response.status).toBe(200);
			expect(await response.text()).toContain(title);
			links.push(process.externalUrl);
		}
		const state = await f.controlState<{ tickets: { url: string; destinationId: string }[] }>();
		expect(state.tickets.map((ticket) => ticket.url).sort()).toEqual(links.sort());
		expect(state.tickets.map((ticket) => ticket.destinationId.split(" ")[0]).sort()).toEqual([
			"Forgejo",
			"GitHub",
			"GitLab",
			"Jira",
		]);
		await f.restartOnNewPort();
		const { processes } = (
			await f.context.app.inject("/api/processes")
		).json<ProcessesListResponseBody>();
		const current = processes.map(({ process }) => process.externalUrl).filter(Boolean);
		const restarted = await f.controlState<typeof state>();
		expect(restarted.tickets).toHaveLength(4);
		expect(current.sort()).toEqual(restarted.tickets.map((ticket) => ticket.url).sort());
		for (const ticket of restarted.tickets) {
			expect(new URL(ticket.url).origin).toBe(f.url);
			expect((await fetch(ticket.url)).status).toBe(200);
		}
	},
	90000,
);

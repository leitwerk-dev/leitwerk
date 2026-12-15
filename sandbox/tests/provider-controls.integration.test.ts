import { expect } from "vitest";
import { control, test } from "../testing/forgejo-fixture.js";

test("provider controls reject escaping repositories, mismatched IDs and nonlocal requests", async ({
	f,
}) => {
	for (const payload of [
		{ operation: "create-issue", repository: "../outside", requestId: "outside-repository" },
		{
			operation: "merge",
			repository: "examples/garden",
			number: 9999,
			requestId: "unknown-pull-request",
		},
		{ operation: "set-lifecycle", requestId: "forbidden-lifecycle" },
	]) {
		expect(
			(await f.context.app.inject({ method: "POST", url: "/__local/providers/control", payload }))
				.statusCode,
		).toBe(400);
	}
	expect(
		(
			await f.context.app.inject({
				method: "POST",
				url: "/__local/providers/control",
				headers: { origin: "https://outside.example" },
				payload: { operation: "create-issue" },
			})
		).statusCode,
	).toBe(403);
	expect(f.context.deps.processes.listAll()).toHaveLength(0);
	// Receipt pages are a sandbox control surface, not ticket-creation behavior.
	const created = await control(f, "create-issue");
	expect(new URL(created.result.html_url).origin).toBe(f.url);
	expect((await fetch(created.result.html_url)).status).toBe(200);
	await f.restart();
	const state = (await f.context.app.inject("/__local/state")).json();
	const link = state.providers.forgejo.repositories[0].issues[0].html_url;
	expect(new URL(link).origin).toBe(f.url);
	const receipt = await fetch(link);
	expect(receipt.status).toBe(200);
	expect(await receipt.text()).toContain(created.result.title);
}, 60000);

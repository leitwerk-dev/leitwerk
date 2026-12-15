import type { FastifyInstance } from "fastify";
import * as v from "valibot";
import type { GithubAccess } from "./github-access.js";

const account = v.object({ id: v.pipe(v.number(), v.safeInteger(), v.minValue(1)) });
const removal = v.variant("action", [
	v.object({
		action: v.literal("removed"),
		member: account,
		repository: v.object({ full_name: v.string() }),
		installation: account,
	}),
	v.object({
		action: v.literal("member_removed"),
		membership: v.object({ user: account }),
		organization: v.object({ login: v.string() }),
		installation: account,
	}),
]);

/** @internal */
export function registerGithubWebhook(app: FastifyInstance, access: GithubAccess) {
	const config = access.collaborators;
	if (!config) return;
	app.register(async (hooks) => {
		// Signatures cover the original bytes. Keep this parser local to the webhook.
		hooks.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) =>
			done(null, body),
		);
		hooks.post<{ Body: Buffer }>("/auth/github/webhook", async (request, reply) => {
			const signature = request.headers["x-hub-signature-256"];
			if (!Buffer.isBuffer(request.body) || !access.validSignature?.(signature, request.body))
				return reply.code(401).send({ error: "Invalid signature" });
			let body: unknown;
			try {
				body = JSON.parse(request.body.toString("utf8"));
			} catch {
				return reply.code(400).send({ error: "Invalid JSON" });
			}
			const event = request.headers["x-github-event"];
			const parsed = v.safeParse(removal, body);
			if (parsed.success && parsed.output.installation.id === config.installation_id) {
				const data = parsed.output;
				if (
					event === "member" &&
					data.action === "removed" &&
					data.repository.full_name.toLowerCase() ===
						`${access.organization}/${config.repository}`.toLowerCase()
				)
					await access.removed(data.member.id);
				if (
					event === "organization" &&
					data.action === "member_removed" &&
					data.organization.login.toLowerCase() === access.organization.toLowerCase()
				)
					await access.removed(data.membership.user.id);
			}
			return reply.code(204).send();
		});
	});
}

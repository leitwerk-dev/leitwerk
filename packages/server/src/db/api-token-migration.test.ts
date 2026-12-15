import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createAuthService } from "../auth/auth-service.js";
import {
	createTestSessionOwner,
	testAuthConfig,
	testOidcEvidence,
} from "../auth/auth-test-helpers.js";
import { hashOpaqueToken } from "../auth/auth-tokens.js";
import { createOwnedDatabaseScope } from "../test-helpers/owned-test-deps.js";
import { createAes256GcmCredentialCipher } from "./credential-cipher.js";
import { closeDatabase, initializeSchema } from "./database.js";
import { createAllRepos } from "./repositories.js";

const { createDatabase, closeOwnedSqlite, openOwnedSqlite } = createOwnedDatabaseScope();

it("migrates legacy storage with sessions, processes and encrypted credentials; preserves token revocation after restart", async () => {
	const root = mkdtempSync(join(tmpdir(), "leitwerk-api-token-migration-"));
	const sqlitePath = join(root, "state.sqlite");
	const cipher = createAes256GcmCredentialCipher(randomBytes(32));
	const actor = { id: "identity:alice", kind: "user" as const, provider: "identity" };
	const config = testAuthConfig();
	try {
		let db = createDatabase({ sqlitePath });
		let repos = createAllRepos(db, { credentialCipher: cipher });
		repos.authSessions.create({
			idHash: hashOpaqueToken("old-session"),
			actor,
			expiresAt: new Date(Date.now() + 60000).toISOString(),
		});
		repos.providerCredentials.create({
			providerId: "example",
			payload: "encrypted-provider-secret",
		});
		db.$client
			.prepare(
				"INSERT INTO process_instances (id, process_id, created_at, updated_at) VALUES ('existing', 'test', '2026-09-01', '2026-09-01')",
			)
			.run();
		db.$client.exec("DROP TABLE api_tokens");
		closeDatabase(db);
		db = createDatabase({ sqlitePath });
		repos = createAllRepos(db, { credentialCipher: cipher });
		expect(readdirSync(join(root, "backups")).filter((name) => name.endsWith(".bak"))).toHaveLength(
			1,
		);
		expect(repos.providerCredentials.get("example")?.payload).toBe("encrypted-provider-secret");
		expect(repos.processes.getById("existing")?.id).toBe("existing");
		const auth = createAuthService({ config, repos });
		expect(await auth.resolveSession("old-session")).toBeNull();
		const owner = await createTestSessionOwner(auth, repos, actor, testOidcEvidence());
		const created = auth.apiTokens.create(owner, "restart", null);
		expect(readFileSync(sqlitePath).includes(Buffer.from(created.secret))).toBe(false);
		expect(JSON.stringify(db.$client.prepare("SELECT * FROM api_tokens").all())).not.toContain(
			created.secret,
		);
		auth.apiTokens.revoke(owner, created.token.id);
		closeDatabase(db);
		db = createDatabase({ sqlitePath });
		const restarted = createAuthService({
			config,
			repos: createAllRepos(db, { credentialCipher: cipher }),
		});
		expect(await restarted.resolveSession("old-session")).toBeNull();
		expect((await restarted.apiTokens.resolve(created.secret)).actor).toBeNull();
		expect(restarted.apiTokens.list(owner)[0].revokedAt).not.toBeNull();
		closeDatabase(db);
	} finally {
		closeOwnedSqlite();
		rmSync(root, { recursive: true, force: true });
	}
});
it("the explicit operator migration matches the current schema", () => {
	const sqlite = openOwnedSqlite(":memory:");
	try {
		initializeSchema(sqlite);
		sqlite.exec(
			"DROP TABLE api_tokens; ALTER TABLE auth_sessions DROP COLUMN oidc_evidence_json; ALTER TABLE auth_sessions DROP COLUMN github_user_id",
		);
		for (const change of [
			"20260908_add_api_tokens",
			"20260909_add_oidc_evidence",
			"20261215_bind_github_credentials",
		])
			sqlite.exec(readFileSync(new URL(`../../migrations/${change}.sql`, import.meta.url), "utf8"));
		expect(() => initializeSchema(sqlite)).not.toThrow();
	} finally {
		sqlite.close();
	}
});

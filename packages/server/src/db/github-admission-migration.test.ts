import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTestSession } from "../auth/auth-test-helpers.js";
import { hashOpaqueToken } from "../auth/auth-tokens.js";
import { createOwnedDatabaseScope } from "../test-helpers/owned-test-deps.js";
import { closeDatabase, initializeSchema } from "./database.js";
import { createAllRepos } from "./repositories.js";

const { createDatabase, closeOwnedSqlite, openOwnedSqlite } = createOwnedDatabaseScope();

it("backs up an existing database and preserves sessions and process state when adding GitHub admissions", () => {
	const root = mkdtempSync(join(tmpdir(), "leitwerk-github-migration-"));
	const sqlitePath = join(root, "state.sqlite");
	try {
		const actor = { id: "github:alice", provider: "github", kind: "user" as const };
		let db = createDatabase({ sqlitePath });
		const cookie = createTestSession(createAllRepos(db), actor);
		db.$client.exec(
			"INSERT INTO process_instances (id,process_id,created_at,updated_at) VALUES ('keep','test','2026-09-01','2026-09-01'); DROP TABLE github_admissions",
		);
		closeDatabase(db);
		db = createDatabase({ sqlitePath });
		const repos = createAllRepos(db);
		expect(readdirSync(join(root, "backups")).filter((name) => name.endsWith(".bak"))).toHaveLength(
			1,
		);
		expect(repos.processes.getById("keep")?.id).toBe("keep");
		expect(repos.authSessions.getValid(hashOpaqueToken(cookie))?.actor).toEqual(actor);
		expect(repos.githubAdmissions.get(actor.id)).toBeUndefined();
		const grant = {
			actorId: actor.id,
			userId: 42,
			organization: "example",
			repository: "project",
			source: "collaborator" as const,
		};
		repos.githubAdmissions.save(grant);
		closeDatabase(db);
		db = createDatabase({ sqlitePath });
		expect(createAllRepos(db).githubAdmissions.active()).toMatchObject([grant]);
		closeDatabase(db);
	} finally {
		closeOwnedSqlite();
		rmSync(root, { recursive: true, force: true });
	}
});

it("accepts the operator SQL migration as the target schema", () => {
	const sqlite = openOwnedSqlite(":memory:");
	try {
		initializeSchema(sqlite);
		sqlite.exec("DROP TABLE github_admissions");
		sqlite.exec(
			readFileSync(
				new URL("../../migrations/20261215_add_github_admissions.sql", import.meta.url),
				"utf8",
			),
		);
		expect(() => initializeSchema(sqlite)).not.toThrow();
	} finally {
		sqlite.close();
	}
});

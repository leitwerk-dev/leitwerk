import { ADMIN_ACTOR } from "@leitwerk-dev/domain";
import { describe, expect, it, vi } from "vitest";
import {
	createScopedSettingsService,
	normalizeSettingsLocator,
	type ScopedSettingsService,
} from "./scoped-settings-service.js";
import {
	createModelAvailabilitySnapshot,
	createTestTurnStart,
} from "./test-helpers/process-model-fixtures.js";
import {
	createSettingsFixture,
	createSettingsProcess,
	model,
	reportLabel,
	repositoryLabel,
	settingsExtension,
} from "./test-helpers/scoped-settings-fixtures.js";

function write(
	settings: ScopedSettingsService,
	change: Pick<Parameters<ScopedSettingsService["write"]>[0], "subjectId" | "key" | "value"> &
		Partial<Parameters<ScopedSettingsService["write"]>[0]>,
) {
	return settings.write({
		reset: false,
		expectedRevision: 0,
		actor: ADMIN_ACTOR,
		...change,
	});
}

const aliases = ["git@example.org:team/repo.git", "https://example.org/team/repo.git"];
function locatorSubjects(settings: ScopedSettingsService) {
	return aliases.map((alias) =>
		settings.discover({
			scopeType: "repository",
			identity: `locator:${alias}`,
			label: alias,
			aliases: [alias],
		}),
	);
}

describe("scoped settings", () => {
	it("shows one availability decision for inherited profiles across an overview and refreshes it on the next read", async () => {
		const { repos, catalog, config } = await createSettingsFixture();
		let recovered = false;
		const settings = createScopedSettingsService({
			repos,
			catalog,
			config,
			modelChoices() {
				const disabledReason = recovered ? undefined : "Provider offline";
				recovered = true;
				return [{ value: "first", label: "First", disabledReason }];
			},
		});
		locatorSubjects(settings);
		write(settings, { subjectId: "instance", key: model.key, value: "first" });
		const errors = async () =>
			(await settings.overview("repository")).items.map((item) => item.errors);
		const unavailable = expect.stringContaining("Provider offline");
		expect(await errors()).toEqual([[unavailable], [unavailable]]);
		expect(await errors()).toEqual([[], []]);
	});

	it("distinguishes discovered subjects from settings content and retains inactive overrides", async () => {
		const { settings, repos } = await createSettingsFixture(undefined, [
			settingsExtension,
			{
				manifest: { id: "discovery", version: "1" },
				scopedSettings: {
					scopes: [{ id: "discovery.project", label: "Projects" }],
					settings: [],
				},
			},
		]);
		const project = settings.discover({
			scopeType: "discovery.project",
			identity: "1",
			label: "Project",
		});
		const repository = settings.discover({
			scopeType: "repository",
			identity: "1",
			label: "Repository",
		});
		expect(settings.listScopes().subjects).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: project.id, active: true, hasSettings: false }),
				expect.objectContaining({ id: repository.id, active: true, hasSettings: true }),
			]),
		);
		const removed = await createSettingsFixture(repos, []);
		const hasSettings = () =>
			removed.settings.listScopes().subjects.find((subject) => subject.id === project.id)
				?.hasSettings;
		expect(hasSettings()).toBe(false);
		const change = {
			subjectId: project.id,
			key: "discovery.retained",
			value: "Retained report label",
			mode: "replace" as const,
			reset: false,
			schemaVersion: 1,
			expectedRevision: 0,
			actor: ADMIN_ACTOR,
		};
		repos.scopedSettings.write(change);
		expect(hasSettings()).toBe(true);
		expect((await removed.settings.preview(project.id)).inactive).toHaveLength(1);
		repos.scopedSettings.write({ ...change, reset: true, expectedRevision: 1 });
		expect(hasSettings()).toBe(false);
		expect((await removed.settings.preview(project.id)).inactive).toHaveLength(0);
	});

	it.each([
		false,
		true,
	])("coalesces verified clone aliases and retains old scope IDs (known provider: %s)", async (knownProvider) => {
		const { settings, repos } = await createSettingsFixture();
		const identity = 'provider:["https://example.org","42"]';
		const provider = knownProvider
			? settings.discover({ scopeType: "repository", identity, label: "team/repo" })
			: null;
		const subjects = locatorSubjects(settings);
		const change = {
			key: repositoryLabel.key,
			value: "Repository guidance",
		};
		for (const subject of subjects) write(settings, { ...change, subjectId: subject.id });
		write(settings, {
			...change,
			subjectId: subjects[1].id,
			key: model.key,
			value: "second",
		});
		const merged = settings.discover({
			scopeType: "repository",
			identity,
			label: "team/repo",
			aliases,
		});
		if (provider) expect(merged.id).toBe(provider.id);
		expect(
			settings.listScopes().subjects.filter((subject) => subject.scopeType === "repository"),
		).toHaveLength(1);
		for (const original of subjects) {
			expect(repos.scopedSettings.getSubject(original.id)?.id).toBe(merged.id);
			expect(settings.resolve(model, { repository: original.id }).value).toBe("second");
			expect(settings.resolve(repositoryLabel, { repository: original.id }).value).toBe(
				"Repository guidance",
			);
			expect(() =>
				write(settings, { ...change, subjectId: original.id, expectedRevision: 1 }),
			).toThrow("changed since");
			const preview = await settings.preview(original.id);
			expect(preview.subject.id).toBe(merged.id);
			expect(
				preview.fields.find((field) => field.key === repositoryLabel.key)?.override?.actor,
			).toEqual(ADMIN_ACTOR);
		}
		const row = repos.scopedSettings.getOverride(merged.id, repositoryLabel.key);
		if (!row) throw new Error("Missing merged override");
		const preview = await settings.previewDraft({
			...change,
			subjectId: subjects[1].id,
			value: "Updated guidance",
			reset: false,
			actor: ADMIN_ACTOR,
		});
		expect(
			preview.fields.find((field) => field.key === repositoryLabel.key)?.effective?.value,
		).toContain("Updated guidance");
		write(settings, {
			...change,
			subjectId: subjects[1].id,
			value: "Updated guidance",
			expectedRevision: row.revision,
		});
		expect(settings.resolve(repositoryLabel, { repository: subjects[0].id }).value).toContain(
			"Updated guidance",
		);
		const beforeRediscovery = repos.scopedSettings.listOverrides();
		settings.discover({
			scopeType: "repository",
			identity,
			label: "renamed",
			aliases: [...aliases].reverse(),
		});
		expect(repos.scopedSettings.listOverrides()).toEqual(beforeRediscovery);
	});
	it.each([
		"value",
		"schema",
	])("keeps conflicting %s overrides intact until the operator resolves them", async (conflict) => {
		const { settings, repos, config, catalog } = await createSettingsFixture();
		const subjects = locatorSubjects(settings);
		for (const [index, subject] of subjects.entries())
			repos.scopedSettings.write({
				subjectId: subject.id,
				key: repositoryLabel.key,
				value: conflict === "value" ? String(index) : "same",
				mode: "replace",
				reset: false,
				schemaVersion: conflict === "schema" ? index + 1 : 1,
				expectedRevision: 0,
				actor: ADMIN_ACTOR,
			});
		const input = {
			scopeType: "repository",
			identity: 'provider:["https://example.org","42"]',
			label: "team/repo",
			aliases,
		};
		const before = repos.scopedSettings.listOverrides();
		expect(() => settings.discover(input)).toThrow(`Compare /settings?scope=${subjects[0].id}`);
		expect(repos.scopedSettings.listOverrides()).toEqual(before);
		expect(repos.scopedSettings.findAlias(aliases[0])?.id).toBe(subjects[0].id);
		const process = repos.processes.create({
			processId: "settings_process",
			selectedTurnId: "run",
		});
		repos.projects.create({
			instanceId: process.id,
			key: "repo",
			repoLocator: aliases[0],
			baseBranch: "main",
			metadata: {
				settingsRepository: { origin: "https://example.org", repositoryId: 42, aliases },
			},
		});
		const restarted = createScopedSettingsService({ repos, config, catalog });
		expect(
			restarted.listScopes().subjects.filter((subject) => subject.scopeType === "repository"),
		).toHaveLength(2);
		expect(() => restarted.capture(process, "run")).toThrow("conflicting overrides");
		write(settings, {
			subjectId: subjects[1].id,
			key: repositoryLabel.key,
			value: null,
			reset: true,
			expectedRevision: 1,
		});
		expect(() => settings.discover(input)).not.toThrow();
		expect(restarted.capture(process, "run")?.values).toContainEqual(
			expect.objectContaining({
				key: repositoryLabel.key,
				value: conflict === "value" ? "0" : "same",
			}),
		);
	});
	it("resolves named compound scopes in declaration order, supports empty replacement and reset revisions", async () => {
		const { settings } = await createSettingsFixture();
		const issueType = settings.discover({
			scopeType: "settings-test.issue-type",
			identity: "bug",
			label: "Bug",
		});
		const project = settings.discover({
			scopeType: "settings-test.project",
			identity: "project-17",
			label: "Project",
		});
		const compound = settings.discover({
			scopeType: "settings-test.project-issue-type",
			identity: "project-17:bug",
			label: "Project Bugs",
			context: { [project.scopeType]: project.id, [issueType.scopeType]: issueType.id },
		});
		for (const [subjectId, value] of [
			["instance", "Instance"],
			[issueType.id, "Bug"],
			[project.id, "Project"],
			[compound.id, "Extra"],
		])
			write(settings, {
				subjectId,
				key: reportLabel.key,
				value,
			});
		const context = { ...compound.context, [compound.scopeType]: compound.id };
		expect(settings.resolve(reportLabel, context).value).toBe("Extra");
		write(settings, {
			subjectId: compound.id,
			key: reportLabel.key,
			value: "",
			expectedRevision: 1,
		});
		expect(settings.resolve(reportLabel, context)).toMatchObject({
			value: "",
			sources: [{ subjectId: compound.id, revision: 2 }],
		});
		write(settings, {
			subjectId: compound.id,
			key: reportLabel.key,
			value: null,
			reset: true,
			expectedRevision: 2,
		});
		expect(settings.resolve(reportLabel, context).value).toBe("Project");
		expect(() =>
			write(settings, {
				subjectId: compound.id,
				key: reportLabel.key,
				value: "Lost edit",
				expectedRevision: 0,
			}),
		).toThrow("changed since");
		expect((await settings.preview(compound.id)).fields[0]?.override?.revision).toBe(3);
	});
	it("keeps aliases and overrides when provider discovery promotes a local identity or a repository is renamed", async () => {
		const { settings, repos } = await createSettingsFixture();
		const repo = settings.discover({
			scopeType: "repository",
			identity: "locator:ssh://git@example.org/team/repo.git",
			label: "old",
			aliases: ["ssh://git@example.org/team/repo.git"],
		});
		write(settings, { subjectId: repo.id, key: model.key, value: "second" });
		const found = settings.discover({
			scopeType: "repository",
			identity: 'provider:["https://example.org","42"]',
			label: "new",
			aliases: ["ssh://git@example.org/team/repo.git", "https://example.org/team/new.git"],
		});
		expect(found.id).toBe(repo.id);
		expect(settings.resolve(model, { repository: found.id }).value).toBe("second");
		expect(repos.scopedSettings.findAlias("https://example.org/team/new.git")?.id).toBe(repo.id);
		expect(() =>
			settings.discover({
				scopeType: "repository",
				identity: "provider:other",
				label: "other",
				aliases: ["https://example.org/team/new.git"],
			}),
		).toThrow("another provider identity");
		expect(normalizeSettingsLocator("/repo/../repo/code")).toBe("/repo/code");
		expect(normalizeSettingsLocator("git@example.org:team/repo.git")).not.toBe(
			normalizeSettingsLocator("https://example.org/team/repo.git"),
		);
	});
	it("retains inactive overrides across extension removal and rejects incompatible reinstalled values", async () => {
		const fixture = await createSettingsFixture();
		write(fixture.settings, { subjectId: "instance", key: reportLabel.key, value: "Retained" });
		const removed = await createSettingsFixture(fixture.repos, []);
		expect((await removed.settings.preview("instance")).inactive).toHaveLength(1);
		const reinstalled = await createSettingsFixture(fixture.repos);
		expect(reinstalled.settings.resolve(reportLabel, {}).value).toBe("Retained");
		const changed = await createSettingsFixture(fixture.repos, [
			{
				...settingsExtension,
				scopedSettings: {
					...settingsExtension.scopedSettings!,
					settings: [{ ...reportLabel, schemaVersion: 2 }, repositoryLabel, model],
				},
			},
		]);
		expect(
			(await changed.settings.preview("instance")).fields.find(
				(field) => field.key === reportLabel.key,
			)?.error,
		).toContain("incompatible schema");
		expect(() => changed.settings.resolve(reportLabel, {})).toThrow("Correct");
	});
	it("uses primary repository settings and keeps captured starts unchanged", async () => {
		const { settings, repos, policy } = await createSettingsFixture();
		const process = createSettingsProcess(repos, ["public", "private"]);
		const subjects = settings.forProcess(process).subjects;
		for (const { project, subject } of subjects)
			write(settings, {
				subjectId: subject.id,
				key: repositoryLabel.key,
				value: `Rules for ${project.key}`,
			});
		write(settings, { subjectId: "instance", key: model.key, value: "first" });
		write(settings, { subjectId: subjects[1].subject.id, key: model.key, value: "second" });
		expect(settings.capture(process, "run")?.explanations[0]).toContain("No primary repository");
		expect(settings.modelDefault(process.processId, "run", process)).toBe("first");
		const bound = repos.processes.update(process.id, {
			metadata: { primaryRepositoryKey: "private" },
		})!;
		expect(settings.modelDefault(process.processId, "run", bound)).toBe("second");
		const captured = settings.capture(bound, "run")!;
		expect(captured.values).toContainEqual(
			expect.objectContaining({ key: repositoryLabel.key, value: "Rules for private" }),
		);
		expect(captured).not.toHaveProperty("reportLabel");
		const template = createTestTurnStart({ instanceId: process.id });
		if (template.state.kind !== "starting" || template.state.start.kind !== "llm")
			throw new Error("Expected LLM start fixture");
		const start = repos.turnStarts.create({
			...template,
			id: undefined,
			state: { kind: "starting", start: { ...template.state.start, scopedSettings: captured } },
		});
		const fingerprint = policy.fingerprint({ process: bound, currentStart: start });
		write(settings, {
			subjectId: subjects[1].subject.id,
			key: repositoryLabel.key,
			value: "Changed",
			expectedRevision: 1,
		});
		expect(settings.capture(bound, "run")?.values).toContainEqual(
			expect.objectContaining({ key: repositoryLabel.key, value: "Changed" }),
		);
		expect(repos.turnStarts.getById(start.id)).toEqual(start);
		expect(policy.fingerprint({ process: bound, currentStart: start })).toBe(fingerprint);
	});
	it("uses the same scoped model for launch, action and retry previews, with explicit choices taking precedence", async () => {
		const { settings, repos, policy } = await createSettingsFixture();
		const process = createSettingsProcess(repos, ["repo"]);
		const subjectId = settings.forProcess(process).context.repository;
		write(settings, { subjectId, key: model.key, value: "second" });
		const availability = createModelAvailabilitySnapshot();
		const request = { kind: "process_turn" as const, process, turnId: "run", availability };
		expect(policy.evaluate(request)).toMatchObject({
			ok: true,
			selection: {
				modelProfileId: "second",
				provenance: { kind: "inherited", source: "scoped_purpose_default" },
			},
		});
		const plan = {
			launcherId: "test",
			processId: process.processId,
			processInput: process,
			projectInputs: repos.projects.listByInstance(process.id),
			startTurnId: "run",
		};
		expect(
			policy.project({
				kind: "launcher_preview",
				processId: process.processId,
				modelConfig: {},
				plan,
				availability,
			}).turns[0].effective.profile?.id,
		).toBe("second");
		expect(
			policy.evaluate({ kind: "launch_plan_turn", plan, turnId: "run", availability }),
		).toMatchObject({ ok: true, selection: { modelProfileId: "second" } });
		for (const [overrides, modelProfileId, source] of [
			[{ process: { ...process, defaultModelProfileId: "second" } }, "second", "instance_default"],
			[
				{ process: { ...process, turnConfigsJson: '{"run":{"modelProfileId":"first"}}' } },
				"first",
				"instance_turn_config",
			],
			[{ modelOverride: "first" }, "first", "action_override"],
		] as const)
			expect(policy.evaluate({ ...request, ...overrides })).toMatchObject({
				selection: { modelProfileId, provenance: { source } },
			});
		expect(
			policy.evaluate({
				...request,
				startKind: "retry",
				modelOverride: null,
				process: {
					...process,
					selectedTurnModelProfileId: "first",
					selectedTurnModelKind: "explicit",
					selectedTurnModelSource: "action_override",
				},
			}),
		).toMatchObject({
			selection: { modelProfileId: "second", provenance: { source: "scoped_purpose_default" } },
		});
		expect(
			policy.evaluate({
				...request,
				availability: createModelAvailabilitySnapshot([
					{ profileId: "first" },
					{ profileId: "second", availability: "unavailable" },
				]),
			}),
		).toMatchObject({
			ok: false,
			code: "model_unavailable",
			selection: { modelProfileId: "second" },
		});
	});
	it("shows an unavailable inherited model with its correction reportLabel", async () => {
		const fixture = await createSettingsFixture();
		write(fixture.settings, { subjectId: "instance", key: model.key, value: "second" });
		const settings = createScopedSettingsService({
			...fixture,
			modelChoices: () => [
				{
					value: "second",
					label: "Second model",
					disabledReason: "Provider credential is missing",
				},
			],
		});
		const field = (await settings.preview("instance")).fields.find(
			(field) => field.key === model.key,
		);
		expect(field?.effective?.value).toBe("second");
		expect(field?.error).toContain("Provider credential is missing");
		expect(field?.error).toContain("choose another model");
	});
	it("retains effective selections and draft values when dynamic choices are unavailable", async () => {
		const definition = {
			...reportLabel,
			choices() {
				throw new Error("Repository discovery unavailable");
			},
		};
		const { settings } = await createSettingsFixture(undefined, [
			{
				...settingsExtension,
				scopedSettings: {
					...settingsExtension.scopedSettings,
					settings: [definition, repositoryLabel, model],
				},
			},
		]);
		const saved = {
			subjectId: "instance",
			key: definition.key,
			value: "Retained selection",
			reset: false,
			expectedRevision: 0,
			actor: ADMIN_ACTOR,
		};
		settings.write(saved);
		const field = (await settings.preview("instance")).fields.find((f) => f.key === definition.key);
		expect(field?.effective?.value).toBe(saved.value);
		expect(field?.error).toBeNull();
		expect(field?.choicesDeferred).toBe(true);
		await expect(settings.choices("instance", definition.key)).rejects.toThrow(
			"Repository discovery unavailable",
		);
		const draft = await settings.previewDraft({
			...saved,
			value: "Local draft",
			expectedRevision: 1,
		});
		expect(draft.fields.find((f) => f.key === definition.key)?.effective?.value).toBe(
			"Local draft",
		);
		expect(settings.resolve(definition, {}).value).toBe(saved.value);
	});
	it("loads, previews and saves values without waiting for dynamic choices", async () => {
		const pending = Promise.withResolvers<readonly { value: string; label: string }[]>();
		const choices = vi.fn(() => pending.promise);
		const definition = { ...reportLabel, choices };
		const { settings } = await createSettingsFixture(undefined, [
			{
				...settingsExtension,
				scopedSettings: {
					...settingsExtension.scopedSettings,
					settings: [definition, repositoryLabel, model],
				},
			},
		]);
		const saved = {
			subjectId: "instance",
			key: definition.key,
			value: "Retained",
			reset: false,
			expectedRevision: 0,
			actor: ADMIN_ACTOR,
		};
		settings.write(saved);
		expect((await settings.preview("instance")).fields[0]).toMatchObject({
			effective: { value: "Retained" },
			choicesDeferred: true,
		});
		expect(
			(await settings.previewDraft({ ...saved, value: "Draft" })).fields[0].effective?.value,
		).toBe("Draft");
		expect(choices).not.toHaveBeenCalled();
		const result = settings.choices("instance", definition.key, "repo");
		expect(choices).toHaveBeenCalledWith(
			{ instance: "instance" },
			{ search: "repo", values: ["Retained"] },
		);
		pending.resolve([{ value: "repo", label: "Repository" }]);
		expect(await result).toEqual([{ value: "repo", label: "Repository" }]);
		await expect(settings.choices("instance", "missing")).rejects.toThrow();
	});
	it("labels saved selections without remote reads and only searches after the declared minimum", async () => {
		const choices = vi.fn(async () => [{ value: "match", label: "Matching repository" }]);
		const definition = {
			...reportLabel,
			key: "settings-test.repositories",
			merge: "replace" as const,
			defaultValue: [] as string[],
			form: {
				...reportLabel.form,
				overview: "repository-mapping" as const,
				control: "multiselect" as const,
				search: { minimumLength: 2 },
			},
			schema: {
				parse(value: unknown) {
					if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string"))
						throw new Error("Expected selections");
					return value as string[];
				},
			},
			choiceLabel: (value: string) => `Known ${value}`,
			choices,
		};
		const { settings } = await createSettingsFixture(undefined, [
			{
				...settingsExtension,
				scopedSettings: {
					...settingsExtension.scopedSettings,
					settings: [definition, reportLabel, repositoryLabel, model],
				},
			},
		]);
		write(settings, { subjectId: "instance", key: definition.key, value: ["saved"] });
		expect((await settings.preview("instance")).fields[0].choices).toEqual([
			{ value: "saved", label: "Known saved" },
		]);
		expect((await settings.overview("instance")).items).toEqual([
			{
				subjectId: "instance",
				customized: ["Report label"],
				mapping: [{ value: "saved", label: "Known saved" }],
				errors: [],
			},
		]);
		settings.write({
			subjectId: "instance",
			key: definition.key,
			value: null,
			reset: true,
			expectedRevision: 1,
			actor: ADMIN_ACTOR,
		});
		expect((await settings.overview("instance")).items).toEqual([
			{ subjectId: "instance", customized: [], mapping: [], errors: [] },
		]);
		write(settings, {
			subjectId: "instance",
			key: definition.key,
			value: ["saved"],
			expectedRevision: 2,
		});
		expect(await settings.choices("instance", definition.key)).toEqual([]);
		expect(await settings.choices("instance", definition.key, " r ")).toEqual([]);
		expect(choices).not.toHaveBeenCalled();
		expect(await settings.choices("instance", definition.key, "repo")).toHaveLength(1);
		expect(choices).toHaveBeenCalledWith(
			{ instance: "instance" },
			{ search: "repo", values: ["saved"] },
		);
	});
	it("hides retained subjects outside configured discovery without losing their overrides", async () => {
		const { settings, repos } = await createSettingsFixture();
		const projects = ["configured", "outside"].map((identity) =>
			settings.discover({ scopeType: "settings-test.project", identity, label: identity }),
		);
		const components = projects.map((parent) =>
			settings.discover({
				scopeType: "settings-test.project-issue-type",
				identity: parent.identity,
				label: parent.label,
				context: { [parent.scopeType]: parent.id },
			}),
		);
		write(settings, {
			subjectId: components[1].id,
			key: reportLabel.key,
			value: "Retained outside scope",
		});
		settings.registerDiscovery("settings-test.project-issue-type", async () => [], {
			includesSubject: (_subject, context) =>
				context["settings-test.project"]?.identity === "configured",
		});
		expect(
			settings
				.listScopes()
				.subjects.filter((subject) => subject.scopeType === "settings-test.project-issue-type")
				.map((subject) => subject.id),
		).toEqual([components[0].id]);
		expect(
			(await settings.preview(components[1].id)).fields.find(
				(field) => field.key === reportLabel.key,
			)?.effective?.value,
		).toBe("Retained outside scope");
		expect(repos.scopedSettings.getSubject(components[1].id)).not.toBeNull();
	});
});

it("retains named selections through seeding, conflicts, provider failure and service restart", async () => {
	const choices = vi.fn(async () => {
		throw new Error("Provider unavailable");
	});
	let resolver: import("@leitwerk-dev/process-sdk").ScopedSettingsResolver;
	const definition: import("@leitwerk-dev/process-sdk").SettingDefinition<
		import("@leitwerk-dev/process-sdk").NamedSelection[]
	> = {
		key: "groups.components",
		scopes: ["groups.project"],
		schemaVersion: 1,
		merge: "replace",
		defaultValue: [],
		form: {
			label: "Component groups",
			group: "Investigation",
			control: "named-selection-list",
			search: { minimumLength: 2 },
		},
		schema: {
			parse: (value) => {
				if (!Array.isArray(value)) throw new Error("Expected groups");
				return value;
			},
		},
		choices,
		choiceLabel: (value) =>
			resolver.findSubject("groups.component", value)?.label ?? `${value} (unavailable)`,
	};
	const modules = [
		settingsExtension,
		{
			manifest: { id: "groups", version: "1" },
			scopedSettings: {
				scopes: [
					{ id: "groups.project", label: "Projects" },
					{ id: "groups.component", label: "Components" },
				],
				settings: [definition],
			},
		},
	];
	const fixture = await createSettingsFixture(undefined, modules);
	resolver = fixture.settings;
	const project = resolver.discover({
		scopeType: "groups.project",
		identity: "project-1",
		label: "Project",
	});
	resolver.discover({
		scopeType: "groups.component",
		identity: "component-1",
		label: "Monitor init",
	});
	const initial = [{ id: "services", name: "Services", values: ["component-1", "missing"] }];
	expect(resolver.seedOverride(project.id, definition, initial)).toBe(true);
	expect(resolver.seedOverride(project.id, definition, [])).toBe(false);
	const preview = await fixture.settings.preview(project.id);
	expect(preview.fields[0].choices).toEqual([
		{ value: "component-1", label: "Monitor init" },
		{ value: "missing", label: "missing (unavailable)" },
	]);
	expect(choices).not.toHaveBeenCalled();
	await fixture.settings.choices(project.id, definition.key, "m");
	expect(choices).not.toHaveBeenCalled();
	await expect(fixture.settings.choices(project.id, definition.key, "mo")).rejects.toThrow(
		"Provider unavailable",
	);
	expect(choices).toHaveBeenLastCalledWith(
		expect.objectContaining({ "groups.project": project.id }),
		{ search: "mo", values: ["component-1", "missing"] },
	);
	const restarted = await createSettingsFixture(fixture.repos, modules);
	resolver = restarted.settings;
	expect((await restarted.settings.preview(project.id)).fields[0].choices).toEqual(
		preview.fields[0].choices,
	);
	expect(() =>
		restarted.settings.write({
			subjectId: project.id,
			key: definition.key,
			value: [],
			reset: false,
			expectedRevision: 0,
			actor: ADMIN_ACTOR,
		}),
	).toThrow("changed since");
	restarted.settings.write({
		subjectId: project.id,
		key: definition.key,
		value: null,
		reset: true,
		expectedRevision: 1,
		actor: ADMIN_ACTOR,
	});
	expect(resolver.seedOverride(project.id, definition, initial)).toBe(false);
	expect(resolver.resolve(definition, { "groups.project": project.id }).value).toEqual([]);
});

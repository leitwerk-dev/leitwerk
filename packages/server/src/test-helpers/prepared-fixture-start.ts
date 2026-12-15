import type { ProcessInstance, ResolvedTurnStart } from "@leitwerk-dev/domain";
import type { ExtensionCatalog } from "@leitwerk-dev/extension-runtime";
import type { PiResourceBundle } from "@leitwerk-dev/worker-protocol";
import type { AppContext } from "../app.js";
import { createPiResourceBundleCache } from "../pi-resources/index.js";
import { Mutation } from "../process-engine/mutation.js";
import { reserveSelectedTurnStart } from "../process-engine/transitions.js";
import { prepareCreatedTurnStarts } from "../process-engine/turn-start-preflight.js";

/** Prepare fixture resources through the same provider preflight as admitted work. @internal */
export async function prepareAcceptedFixtureStart(
	ctx: AppContext,
	process: ProcessInstance,
	turnId: string,
	contributions: ExtensionCatalog["piContributions"],
): Promise<{
	/** @internal */
	start: Extract<ResolvedTurnStart, { kind: "llm" }>;
	/** @internal */
	bundle: PiResourceBundle;
}> {
	const profileId =
		process.selectedTurnModelProfileId ??
		process.defaultModelProfileId ??
		ctx.config.process_configs?.[process.processId]?.default_model_profile;

	const mutation = new Mutation({
		...process,
		selectedTurnId: turnId,
		selectedTurnModelProfileId: profileId ?? null,
	});
	reserveSelectedTurnStart(mutation, turnId, "llm");
	const bundleCache = createPiResourceBundleCache();
	const result = await prepareCreatedTurnStarts(
		{
			config: ctx.config,
			processModelPolicy: ctx.deps.processModelPolicy,
			registry: ctx.modelProviderRegistry,
			modelStatusCache: ctx.modelStatusCache,
			piContributions: contributions,
			bundleCache,
			projects: ctx.deps.projects,
			processSkills: ctx.deps.processSkills,
		},
		mutation,
	);
	if (!result.ok) throw new Error(`Cannot prepare accepted fixture: ${result.message}`);
	if (!mutation.start) throw new Error("Missing fixture start");
	const state = mutation.start.state;
	if (state.kind !== "starting" || state.start.kind !== "llm") {
		throw new Error(
			`Cannot prepare accepted fixture: ${state.kind === "preparation_failed" ? state.safeSummary : state.kind}`,
		);
	}
	const bundle = bundleCache.get(state.start.piResourceSnapshotDigest);
	if (!bundle) throw new Error("Prepared fixture resource bundle is missing");
	return {
		/** @internal */
		start: state.start,
		/** @internal */
		bundle,
	};
}

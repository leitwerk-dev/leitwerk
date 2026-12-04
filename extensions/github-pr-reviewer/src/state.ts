import type { Codec } from "@leitwerk-dev/process-sdk";
import type { OpenFinding, Report } from "./report.js";
import type { Revision } from "./revision.js";
import { type ReviewTarget, record } from "./scope.js";

/** @internal */
export interface Params extends ReviewTarget {
	initialRevision: Revision;
}

/** @internal */
export interface State {
	cycle: number;
	revision: Revision;
	baseline?: Revision;
	open: OpenFinding[];
	report?: Report;
	pending?: boolean;
	context?: { title: string; body: string };
}

const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function revision(value: unknown) {
	const v = record(value);
	if (
		![v.headSha, v.baseSha, v.mergeBaseSha].every((s) => typeof s === "string" && sha.test(s)) ||
		!Array.isArray(v.commits)
	)
		throw new Error("Invalid captured review revision");
	return v as unknown as Revision;
}

/** @internal */
export const paramsCodec: Codec<Params> = {
	parse(value) {
		const p = record(value);
		const config = record(p.config);
		const stringArray = (value: unknown) =>
			Array.isArray(value) && value.every((entry) => typeof entry === "string");
		if (
			typeof p.apiBaseUrl !== "string" ||
			!Number.isSafeInteger(p.repositoryId) ||
			!Number.isSafeInteger(p.prNumber) ||
			Number(p.repositoryId) < 1 ||
			Number(p.prNumber) < 1 ||
			typeof p.tagAdmitted !== "boolean" ||
			typeof config.profile !== "string" ||
			typeof config.sshCredentialRef !== "string" ||
			!stringArray(config.repositories) ||
			!stringArray(config.tags) ||
			!stringArray(config.renovateLogins) ||
			typeof config.reviewExternalContributors !== "boolean"
		)
			throw new Error("Invalid GitHub review target");
		revision(p.initialRevision);
		return p as unknown as Params;
	},
	serialize: (value) => value,
};

/** @internal */
export const stateCodec: Codec<State> = {
	parse(value) {
		const s = record(value);
		if (!Number.isSafeInteger(s.cycle) || Number(s.cycle) < 1 || !Array.isArray(s.open))
			throw new Error("Invalid review cycle state");
		revision(s.revision);
		if (s.baseline !== undefined) revision(s.baseline);
		return s as unknown as State;
	},
	serialize: (value) => value,
};

/** @internal */
export function initialState(params: Params): State {
	return { cycle: 1, revision: params.initialRevision, open: [] };
}

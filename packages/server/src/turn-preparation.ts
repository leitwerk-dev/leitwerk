import type { TurnStartRecord } from "@leitwerk-dev/domain";
import type { RepositoryBundle } from "./db/repositories.js";
import { resolveStartRecovery } from "./turn-recovery.js";

const MAX_PREPARATION_BYTES = 65_536;

/** Continue inherits the nearest checkpoint. Selecting a turn or retrying starts a new chain. @internal */
export function resolveTurnPreparation(
	start: TurnStartRecord,
	deps: Pick<RepositoryBundle, "events" | "turnStarts" | "turnRecords">,
) {
	if (start.turnType !== "llm") return undefined;
	const visited = new Set<string>();
	let current = start;
	for (;;) {
		if (visited.has(current.id)) throw new Error("Cyclic Continue history");
		visited.add(current.id);
		if (current.state.kind === "accepted") {
			const sourceTurnRecordId = current.state.turnRecordId;
			const checkpoint = deps.events
				.listByInstanceTurnRecordEventTypes(current.instanceId, sourceTurnRecordId, [
					"turn.prepared",
				])
				.find(
					(event) =>
						event.data.turnRecordId === sourceTurnRecordId && event.data.data !== undefined,
				);
			if (checkpoint) return { sourceTurnRecordId, data: checkpoint.data.data };
		}
		if (!current.continuation) return undefined;
		const parent = resolveStartRecovery(current, deps)?.start;
		if (!parent) throw new Error("Invalid Continue history");
		current = parent;
	}
}

export function normalizeTurnPreparationData(
	value: unknown,
): { ok: true; data: unknown } | { ok: false } {
	if (value === undefined) return { ok: false };
	let serialized: string;
	try {
		serialized = JSON.stringify(value);
	} catch {
		return { ok: false };
	}
	if (serialized === undefined || Buffer.byteLength(serialized, "utf8") > MAX_PREPARATION_BYTES)
		return { ok: false };
	try {
		return { ok: true, data: JSON.parse(serialized) as unknown };
	} catch {
		return { ok: false };
	}
}

export function recordTurnPreparation(
	deps: Pick<RepositoryBundle, "processes" | "turnRecords" | "events">,
	input: { instanceId: string; turnRecordId: string; data: unknown },
): boolean {
	const process = deps.processes.getById(input.instanceId);
	const turnRecord = deps.turnRecords.getById(input.turnRecordId);
	const normalized = normalizeTurnPreparationData(input.data);
	if (
		!process ||
		!turnRecord ||
		turnRecord.instanceId !== input.instanceId ||
		process.currentExecution?.id !== turnRecord.turnStartRecordId ||
		turnRecord.status !== "running" ||
		turnRecord.turnType !== "llm" ||
		process.selectedTurnId !== turnRecord.turnId ||
		!normalized.ok
	) {
		return false;
	}
	const existing = deps.events.listByInstanceTurnRecordEventTypes(
		input.instanceId,
		input.turnRecordId,
		["turn.prepared"],
	);
	if (existing.length > 0) return false;
	deps.events.create({
		instanceId: input.instanceId,
		eventType: "turn.prepared",
		data: { turnRecordId: input.turnRecordId, data: normalized.data },
	});
	return true;
}

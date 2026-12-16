import type { ProcessInstance } from "@leitwerk-dev/domain";
import { createDurableWsFrame } from "@leitwerk-dev/protocol";

/** @internal */
export function durableFrame(input: Parameters<typeof createDurableWsFrame>[0]) {
	return createDurableWsFrame({ ...input, sentAt: "2026-01-01T12:00:00Z" });
}

/** @internal */
export function processCreatedFrame() {
	const process = {
		id: "agt_created",
		processId: "review_process",
		selectedTurnId: "review",
		lifecycleStatus: "active",
		currentExecution: null,
		planRevision: 0,
		title: "Created review",
		externalId: null,
		externalUrl: null,
		metadata: null,
		paramsJson: null,
		stateJson: null,
		createdAt: "2026-01-01T10:00:00Z",
		updatedAt: "2026-01-01T11:00:00Z",
		closedAt: null,
	} satisfies ProcessInstance;
	return durableFrame({
		type: "process.created",
		payload: { process, processId: process.processId },
	});
}

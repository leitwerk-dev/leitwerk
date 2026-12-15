import {
	buildWorkerRuntimeDefinition,
	type ResolvedWorkerProcess,
} from "@leitwerk-dev/extension-runtime";
import {
	automaticTurn,
	compileProcess,
	emptyParamsCodec,
	type TurnDefinition,
	type WorkerTurnHandler,
} from "@leitwerk-dev/process-sdk";

/** @internal */
export function workerProcess(
	entry: string,
	turn: TurnDefinition,
	handler?: WorkerTurnHandler,
): ResolvedWorkerProcess {
	const process = compileProcess({
		id: "test_process",
		displayName: "Test",
		entry,
		paramsCodec: emptyParamsCodec,
		stateCodec: emptyParamsCodec,
		initialState: () => ({}),
		turns: { [entry]: turn },
		...(handler ? { worker: { turns: { [entry]: handler } } } : {}),
	});
	return buildWorkerRuntimeDefinition(process);
}

/** @internal */
export function automaticProcess(handler: WorkerTurnHandler): ResolvedWorkerProcess {
	return workerProcess(
		"run",
		automaticTurn({
			description: "Run automatically",
			run: () => ({ outcome: "done" }),
			turnEnd: { outcome: "done", complete: true },
		}),
		handler,
	);
}

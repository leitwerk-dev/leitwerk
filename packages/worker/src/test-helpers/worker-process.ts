import {
	buildWorkerRuntimeDefinition,
	type ResolvedWorkerProcess,
} from "@leitwerk-dev/extension-runtime";
import {
	type AutomaticTurnDefinition,
	automaticTurn,
	compileProcess,
	emptyParamsCodec,
	type TurnDefinition,
} from "@leitwerk-dev/process-sdk";

/** @internal */
export function workerProcess(entry: string, turn: TurnDefinition): ResolvedWorkerProcess {
	const process = compileProcess({
		id: "test_process",
		displayName: "Test",
		entry,
		paramsCodec: emptyParamsCodec,
		stateCodec: emptyParamsCodec,
		initialState: () => ({}),
		turns: { [entry]: turn },
	});
	return buildWorkerRuntimeDefinition(process);
}

/** @internal */
export function automaticProcess(run: AutomaticTurnDefinition["run"]): ResolvedWorkerProcess {
	return workerProcess(
		"run",
		automaticTurn({
			description: "Run automatically",
			run,
			turnEnd: { outcome: "done", complete: true },
		}),
	);
}

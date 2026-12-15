import type { CompiledProcess, ProcessRuntimeCapabilities } from "@leitwerk-dev/process-sdk";
import type { ExtensionCatalog } from "./extension-loader.js";

interface StoredProcessData {
	paramsJson?: string | null;
	stateJson?: string | null;
}

/** Worker process with decoded params and state. @internal */
export interface ResolvedWorkerProcess<TParams = unknown, TState = unknown>
	extends Pick<
		CompiledProcess<TParams, TState>,
		| "entryTurnId"
		| "turns"
		| "workerTurns"
		| "repositoryCredentials"
		| "pinnedRepositoryCheckout"
		| "piConfig"
	> {
	/** @internal */
	processId: string;
	/** @internal */
	runtime: ProcessRuntimeCapabilities &
		Required<Pick<ProcessRuntimeCapabilities, "developmentTools" | "docker">>;
	/** @internal */
	params: TParams;
	/** @internal */
	state: TState;
}

/** Stored JSON takes precedence over explicit test values and codec defaults. @internal */
export function buildWorkerRuntimeDefinition<TParams = unknown, TState = unknown>(
	extensionProcess: CompiledProcess<TParams, TState>,
	options?: StoredProcessData & { params?: TParams; state?: TState },
): ResolvedWorkerProcess<TParams, TState> {
	let params: TParams;
	if (options?.paramsJson) {
		params = extensionProcess.paramsCodec.parse(JSON.parse(options.paramsJson));
	} else if (options && Object.hasOwn(options, "params")) {
		params = options.params as TParams;
	} else {
		params = extensionProcess.paramsCodec.parse(undefined);
	}

	let state: TState;
	if (options?.stateJson) {
		state = extensionProcess.stateCodec.parse(JSON.parse(options.stateJson));
	} else if (options && Object.hasOwn(options, "state")) {
		state = options.state as TState;
	} else {
		state = extensionProcess.initialState(params);
	}

	return {
		processId: extensionProcess.id,
		entryTurnId: extensionProcess.entryTurnId,
		turns: extensionProcess.turns,
		workerTurns: extensionProcess.workerTurns,
		repositoryCredentials: extensionProcess.repositoryCredentials,
		pinnedRepositoryCheckout: extensionProcess.pinnedRepositoryCheckout,
		runtime: {
			developmentTools: extensionProcess.runtime?.developmentTools === true,
			...(extensionProcess.runtime?.repositoryCheckout
				? { repositoryCheckout: extensionProcess.runtime.repositoryCheckout }
				: {}),
			...(extensionProcess.runtime?.repositorySubmodules
				? { repositorySubmodules: extensionProcess.runtime.repositorySubmodules }
				: {}),
			docker: extensionProcess.runtime?.docker === true,
		},
		params,
		state,
		piConfig: extensionProcess.piConfig,
	};
}

/** @internal */
export function createCatalogWorkerDefinitionResolver(
	catalog: Pick<ExtensionCatalog, "processes">,
): (processId: string, opts?: StoredProcessData) => ResolvedWorkerProcess | undefined {
	return (processId, opts) => {
		const extensionProcess = catalog.processes.get(processId);
		return extensionProcess && buildWorkerRuntimeDefinition(extensionProcess, opts);
	};
}

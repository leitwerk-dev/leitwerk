import type { TurnId } from "@leitwerk-dev/domain";
import {
	type BuiltWorkerProcessDefinition,
	createWorkerProcessBuilder,
	type ExtensionProcessDefinition,
	type ProcessPiConfig,
	type ProcessTurnBinding,
	type TurnDefinition,
} from "@leitwerk-dev/process-sdk";
import type { ExtensionCatalog } from "./extension-loader.js";

/** @internal */
export interface RuntimeProcessDefinitionBuildOptions<TParams = unknown, TState = unknown> {
	/** @internal */
	params?: TParams;
	/** @internal */
	state?: TState;
}

/**
 * Resolved worker process definition with params and state ready for runtime.
 */
/** @internal */
export interface ResolvedWorkerProcess<TParams = unknown, TState = unknown> {
	/** @internal */
	processId: string;
	/** @internal */
	startTurnId: TurnId;
	/** @internal */
	turns: ReadonlyMap<TurnId, ProcessTurnBinding<TurnDefinition<TParams, TState>>>;
	/** @internal */
	definition: BuiltWorkerProcessDefinition;
	/** @internal */
	repositoryCredentials?: ExtensionProcessDefinition<TParams, TState>["repositoryCredentials"];
	/** @internal */
	pinnedRepositoryCheckout?: ExtensionProcessDefinition<
		TParams,
		TState
	>["pinnedRepositoryCheckout"];
	/** @internal */
	runtime: {
		/** @internal */
		readonly developmentTools: boolean;
		/** @internal */
		readonly repositoryCheckout?: "eager" | "on_demand" | "none";
		/** @internal */
		readonly repositorySubmodules?: "best_effort";
		/** @internal */
		readonly docker: boolean;
	};
	/** @internal */
	params: TParams;
	/** @internal */
	state: TState;
	/** @internal */
	piConfig?: ProcessPiConfig;
}

/**
 * Build a ResolvedWorkerProcess directly from an extension process definition.
 * Resolves params/state from options or codec defaults. Parses paramsJson/stateJson
 * when provided.
 */
/** @internal */
export function buildWorkerRuntimeDefinition<TParams = unknown, TState = unknown>(
	extensionProcess: ExtensionProcessDefinition<TParams, TState>,
	options?: RuntimeProcessDefinitionBuildOptions<TParams, TState> & {
		/** @internal */
		paramsJson?: string | null;
		/** @internal */
		stateJson?: string | null;
	},
): ResolvedWorkerProcess<TParams, TState> | undefined {
	if (!extensionProcess.worker) {
		return undefined;
	}

	const proc = createWorkerProcessBuilder<TParams, TState>();
	extensionProcess.worker(proc);
	const built = proc.getDefinition();
	if (built.startTurnId === null) {
		return undefined;
	}
	if (built.startTurnId !== extensionProcess.entryTurnId) {
		throw new Error(
			`Worker process '${extensionProcess.id}' declares start turn '${built.startTurnId}' but the process entry turn is '${extensionProcess.entryTurnId}'`,
		);
	}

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
		startTurnId: extensionProcess.entryTurnId,
		turns: extensionProcess.turns,
		definition: built as BuiltWorkerProcessDefinition,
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

/**
 * Create a resolver that returns a ResolvedWorkerProcess from the catalog.
 */
/** @internal */
export function createCatalogWorkerDefinitionResolver(
	catalog: Pick<ExtensionCatalog, "processes">,
): (
	processId: string,
	opts?: {
		/** @internal */
		paramsJson?: string | null;
		/** @internal */
		stateJson?: string | null;
	},
) => ResolvedWorkerProcess | undefined {
	return (processId, opts) => {
		const extensionProcess = catalog.processes.get(processId);
		if (!extensionProcess) {
			return undefined;
		}
		return buildWorkerRuntimeDefinition(extensionProcess, opts);
	};
}

import { createHash } from "node:crypto";
import type { CoreServerSetupDeps } from "@leitwerk-dev/process-sdk";
import {
	consumeTriggerFile,
	defineProcessWatcherSource,
	parseProcessWatcherLaunchModelConfig,
	readTriggerFile,
	runProcessWatcherCheck,
} from "@leitwerk-dev/process-sdk";
import { emptyPollResult, parseDurationMs } from "@leitwerk-dev/watcher-utils";

/** @internal */
export interface FilesystemWatcherEvent {
	/** @internal */
	filePath: string;
	/** @internal */
	content: string;
}

/** @internal */
export interface FilesystemWatcherConfig {
	/** @internal */
	pollInterval: string;
	/** @internal */
	filePath: string;
}

function record(value: unknown, subject: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`${subject} must be an object`);
	}
	return value as Record<string, unknown>;
}

function nonEmptyString(value: unknown, path: string): string {
	if (typeof value !== "string" || value.trim() === "") {
		throw new Error(`${path} must be a non-empty string`);
	}
	return value;
}

/** @internal */
export const filesystemWatcherSource = defineProcessWatcherSource<
	FilesystemWatcherConfig,
	FilesystemWatcherEvent
>({
	id: "@leitwerk-dev/showcase-processes.file",
	label: "File",
	parseConfig(raw) {
		const config = record(raw, "watcher config");
		if (config.type !== undefined && config.type !== "filesystem") {
			throw new Error("type must be 'filesystem' when specified");
		}
		if (typeof config.enabled !== "boolean") {
			throw new Error("enabled must be a boolean");
		}
		const pollInterval = nonEmptyString(config.poll_interval, "poll_interval");
		if (parseDurationMs(pollInterval, -1, { allowHours: true }) <= 0) {
			throw new Error("poll_interval must be a positive duration");
		}
		return {
			config: {
				pollInterval,
				filePath: nonEmptyString(config.file_path, "file_path"),
			},
			enabled: config.enabled,
			launchModelConfig: parseProcessWatcherLaunchModelConfig(config.launch),
		};
	},
	presentConfig(config) {
		return {
			targetSummary: `${config.filePath} contains nonblank text; the same text will not start another run`,
			pollInterval: config.pollInterval,
			details: [{ label: "File path", value: config.filePath, format: "code" }],
		};
	},
});

/** @internal */
export function createFilesystemWatcherProvider(deps: CoreServerSetupDeps) {
	const watchers = deps.processWatchers?.listBySource(filesystemWatcherSource) ?? [];
	const pollers = watchers.map((watcher) =>
		deps.polling.create({
			id: `showcase-filesystem:${watcher.processId}:${watcher.watcherId}`,
			pollInterval: () => watcher.config.pollInterval,
			isEnabled: () => watcher.enabled,
			defaultIntervalMs: 1_000,
			async pollOnce() {
				const result = emptyPollResult();
				await runProcessWatcherCheck(deps, watcher, result, async (check, result) => {
					const file = await readTriggerFile(watcher.config.filePath);
					if (file === null || file.trim() === "") return;
					const content = file.trim();
					const sourceEventKey = createHash("sha256")
						.update(`${watcher.config.filePath}\0${content}`)
						.digest("hex");
					check.matched(sourceEventKey);
					const launched = await check.launch(
						watcher,
						{ filePath: watcher.config.filePath, content },
						`showcase-filesystem:${watcher.processId}:${watcher.watcherId}:${sourceEventKey}`,
					);
					if (launched.process) {
						try {
							await consumeTriggerFile(watcher.config.filePath);
						} catch (error) {
							check.acknowledgementFailed();
							result.errors.push(
								error instanceof Error ? error.message : "File acknowledgement failed",
							);
						}
						if (launched.committedNewProcess !== false) result.created.push(launched.process.id);
					}
					if (launched.error) {
						result.errors.push(`${watcher.processId}:${watcher.watcherId}:${launched.error}`);
					} else if (!launched.process || launched.committedNewProcess === false) {
						result.skipped.push(`${watcher.processId}:${watcher.watcherId}`);
					}
				});
				return result;
			},
		}),
	);
	return {
		/** @internal */
		pollers,
	};
}

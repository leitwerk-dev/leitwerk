import path from "node:path";
import { asUnknownRecord, isProviderRetryAt } from "@leitwerk-dev/domain";
import type { PiManagedBootstrapOptions } from "./pi-adapter.js";

/** Only a single matching managed extension failure can request startup recovery. @internal */
export class ProviderStartupFailure extends Error {
	readonly code = "provider_startup_transient";

	constructor(
		message: string,
		readonly retryAt?: number,
	) {
		super(message);
	}

	static fromReport(
		opts: PiManagedBootstrapOptions,
		diagnostic: { path: string; error: string },
		report: unknown,
	): ProviderStartupFailure | undefined {
		const data = asUnknownRecord(report);
		if (!data || data.providerId !== opts.manifest.model.providerId) return;
		const resource = opts.manifest.provenance.find(
			(item) => item.kind === "extension" && item.snapshotPath === data.snapshotPath,
		);
		if (
			!resource ||
			path.resolve(opts.agentDir, resource.snapshotPath) !== path.resolve(diagnostic.path)
		)
			return;
		const { retryAt } = data;
		if (retryAt !== undefined && !isProviderRetryAt(retryAt)) return;
		return new ProviderStartupFailure(diagnostic.error, retryAt);
	}
}

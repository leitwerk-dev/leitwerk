import { fileURLToPath } from "node:url";
import type { LeitwerkExtensionModule } from "@leitwerk-dev/process-sdk";

/** The built-in extensions use their manifest id as the workspace package name. */
export function builtInDevelopment(extensions: readonly LeitwerkExtensionModule[]) {
	return {
		extensions: extensions.map(({ manifest }) =>
			fileURLToPath(new URL("../", import.meta.resolve(`@leitwerk-dev/${manifest.id}`))),
		),
		watchPaths: [fileURLToPath(new URL(".", import.meta.url))],
	};
}

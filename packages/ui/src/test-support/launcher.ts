import { vi } from "vitest";
import { type LauncherSubmitResult, launchLauncher } from "../lib/api.js";

/** Keep one submission pending while the operator edits or navigates. @internal */
export function deferLaunch(result: LauncherSubmitResult) {
	let finish!: () => void;
	const pending = new Promise<LauncherSubmitResult>((resolve) => {
		finish = () => resolve(result);
	});
	vi.mocked(launchLauncher).mockReturnValueOnce(pending);
	return finish;
}

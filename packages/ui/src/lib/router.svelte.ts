export type { Page, Route } from "./router-logic.js";
export {
	buildAvailableSkillPath,
	buildCreateProcessPath,
	buildFutureLaunchPath,
	buildHomePath,
	buildInstalledSkillPath,
	buildProcessesPath,
	buildProcessPath,
	buildSkillsPath,
	buildWatchersPath,
	matchRoute,
} from "./router-logic.js";

import { derived, writable } from "svelte/store";
import { canonicalizeRoutePath, matchRoute } from "./router-logic.js";

interface NavigateOptions {
	replace?: boolean;
	state?: unknown;
}

function readCurrentLocationPath(): string {
	const path = `${window.location.pathname}${window.location.search}${window.location.hash}`;
	const canonical = canonicalizeRoutePath(path);
	if (canonical !== path) history.replaceState(history.state, "", canonical);
	return canonical;
}

const currentLocationPath = writable(readCurrentLocationPath());
export const locationStore = derived(currentLocationPath, (locationPath) => locationPath);
export const routeStore = derived(currentLocationPath, (locationPath) => matchRoute(locationPath));

/** @internal */
export function shouldFollowLink(event: MouseEvent): boolean {
	return (
		!event.defaultPrevented &&
		event.button === 0 &&
		!event.metaKey &&
		!event.ctrlKey &&
		!event.shiftKey &&
		!event.altKey
	);
}

export function followLink(event: MouseEvent, to: string): void {
	if (!shouldFollowLink(event)) return;
	event.preventDefault();
	navigate(to);
}

export function navigate(to: string, options: NavigateOptions = {}) {
	if (options.replace) {
		history.replaceState(options.state ?? null, "", to);
	} else {
		history.pushState(options.state ?? null, "", to);
	}
	currentLocationPath.set(readCurrentLocationPath());
}

window.addEventListener("popstate", () => {
	currentLocationPath.set(readCurrentLocationPath());
});

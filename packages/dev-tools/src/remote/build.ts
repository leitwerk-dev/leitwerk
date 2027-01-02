import { existsSync } from "node:fs";
import path from "node:path";
import { run } from "../command.js";
import { devWatchPaths, loadWorkspaceComposition, standalonePackages } from "../composition.js";
import { coreEnvironment } from "../core-checkout.js";
import { buildPackages } from "../development.js";
import {
	assertSelection,
	compositionPath,
	type DevelopmentOptions,
	localComposition,
	workspaceRoot,
} from "../selection.js";
import { findPackageDirectory, packageDirectory } from "../workspace.js";
import { dependencyBase, exportRevision } from "./export.js";

/** @internal */
export function remoteWorkspace(options: DevelopmentOptions) {
	const root = workspaceRoot(options);
	const core =
		existsSync(path.join(root, "packages/server/package.json")) &&
		existsSync(path.join(root, "scripts/build-composed.ts"));
	const selection = core ? undefined : assertSelection(options, "build");
	const manifest =
		core && !options.compositionPath && !existsSync(compositionPath(options))
			? path.join(root, "deploy/kubernetes/dev/leitwerk.composition.yaml")
			: compositionPath(options);
	const input = selection?.input ?? loadWorkspaceComposition(manifest);
	const checkout = core ? root : selection?.mode === "local" ? selection.checkout : undefined;
	const packages =
		selection?.mode === "release"
			? selection.packages
			: standalonePackages(input.packages, checkout);
	return {
		base: process.env.LEITWERK_DEV_BASE ?? dependencyBase(root),
		watchPaths: [
			manifest,
			input.runtimeConfigPath,
			path.join(root, "package.json"),
			path.join(input.workspaceRoot, "package.json"),
			path.join(root, "package-lock.json"),
			...devWatchPaths(),
			...packages.map((p) => p.dir),
			...(checkout
				? [
						path.join(checkout, "packages"),
						path.join(checkout, "extensions"),
						path.join(checkout, "scripts"),
					]
				: []),
		],
		async build() {
			if (checkout) {
				const env = {
					...coreEnvironment(),
					LEITWERK_COMPOSITION_PATH:
						selection?.mode === "local" ? localComposition(root, selection) : manifest,
				};
				for (const script of ["build", "build:ext-ui"])
					await run("npm", ["run", script], { cwd: checkout, env });
				// Keep core's incremental checks between saves. A standalone extension may
				// have no declaration project, so check it separately without emitting.
				await run(
					process.execPath,
					[
						path.join(packageDirectory("typescript", checkout), "bin/tsc"),
						"-b",
						"--emitDeclarationOnly",
						"tsconfig.json",
					],
					{ cwd: checkout, env },
				);
			} else {
				await buildPackages(packages);
			}
			const projects = packages.map((p) => p.dir);
			if (!projects.length && input.workspaceRoot !== checkout) projects.push(input.workspaceRoot);
			for (const dir of projects) {
				if (!existsSync(path.join(dir, "tsconfig.json"))) continue;
				// Standalone extensions can share the checkout's compiler and use
				// noCheck for their build. The upload still requires a semantic check.
				const compiler =
					findPackageDirectory("typescript", dir) ??
					packageDirectory("typescript", input.workspaceRoot);
				const tsc = path.join(compiler, "bin/tsc");
				await run(process.execPath, [tsc, "--noEmit", "--noCheck", "false", "-p", dir], {
					cwd: dir,
				});
			}
			return exportRevision(input, this.base, checkout);
		},
	};
}

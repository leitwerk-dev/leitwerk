import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
	resolvePiResourceDirectories,
	resolveSkillPackPath,
} from "@leitwerk-dev/extension-runtime";
import { packageDirectory, readWorkspacePackage, type WorkspacePackage } from "./workspace.js";

/** Package-based exports can only select the package's declared extension entry. @internal */
export function resolveSourcePackage(
	source: string,
	workspace: ReadonlyMap<string, WorkspacePackage>,
	root: string,
): WorkspacePackage {
	if (!path.isAbsolute(source))
		return workspace.get(source) ?? readWorkspacePackage(packageDirectory(source, root));
	if (path.basename(source) === "package.json") return readWorkspacePackage(path.dirname(source));
	if (statSync(source).isDirectory()) return readWorkspacePackage(source);
	const file = realpathSync(source);
	let dir = path.dirname(file);
	while (!existsSync(path.join(dir, "package.json"))) {
		if (dir === path.dirname(dir))
			throw new Error(`No package.json for extension source ${source}`);
		dir = path.dirname(dir);
	}
	const pkg = readWorkspacePackage(dir);
	const extension = pkg.leitwerk?.extension;
	if (
		![extension?.source, extension?.import].some(
			(entry) => entry && path.resolve(dir, entry) === file,
		)
	)
		throw new Error(
			`Cannot package ${source}. Use the declared extension source or import entry of ${pkg.name}.`,
		);
	return pkg;
}

/** Resolve against the source tree for upload or the copied package for bundle checks. @internal */
export function declaredResources({ dir, name, leitwerk }: WorkspacePackage, root = dir) {
	const { skillDirectories, promptDirectories } = resolvePiResourceDirectories(
		root,
		name,
		leitwerk?.pi?.resources,
	);
	const skills = resolveSkillPackPath(root, leitwerk?.skills);
	return [...skillDirectories, ...promptDirectories, ...(skills ? [skills] : [])];
}

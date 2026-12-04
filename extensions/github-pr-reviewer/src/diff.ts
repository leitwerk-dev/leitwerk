import { spawnSync } from "node:child_process";
import { repositoryGitArgs, repositoryGitSubprocessEnv } from "@leitwerk-dev/process-sdk";
import { resolveGitBinary } from "@leitwerk-dev/process-sdk/git-binary";
import { anchorKey } from "./report.js";
import type { Revision } from "./revision.js";

function git(dir: string, args: string[]) {
	return spawnSync(resolveGitBinary(), repositoryGitArgs(args), {
		cwd: dir,
		env: repositoryGitSubprocessEnv("", { GIT_TERMINAL_PROMPT: "0" }),
		encoding: "utf8",
		timeout: 20_000,
		maxBuffer: 1024 * 1024,
	});
}

/** @internal */
export function verifyCheckout(dir: string, revision: Revision) {
	const head = git(dir, ["rev-parse", "HEAD"]);
	const base = git(dir, ["merge-base", revision.headSha, revision.mergeBaseSha]);
	if (
		head.status !== 0 ||
		base.status !== 0 ||
		head.stdout.trim() !== revision.headSha ||
		base.stdout.trim() !== revision.mergeBaseSha
	)
		throw new Error("Review checkout does not match the captured revision");
}

/** Parse only actual hunk lines, never strings resembling file headers inside a hunk. @internal */
export function diffAnchors(diff: string) {
	let leftPath = "",
		rightPath = "",
		left = 0,
		right = 0,
		oldRemaining = 0,
		newRemaining = 0;
	const anchors = new Set<string>();
	for (const text of diff.split("\n")) {
		if (oldRemaining || newRemaining) {
			if (text.startsWith("-") && oldRemaining) {
				if (leftPath)
					anchors.add(anchorKey({ path: rightPath || leftPath, side: "LEFT", line: left }));
				left++;
				oldRemaining--;
			} else if (text.startsWith("+") && newRemaining) {
				if (rightPath) anchors.add(anchorKey({ path: rightPath, side: "RIGHT", line: right }));
				right++;
				newRemaining--;
			} else if (text.startsWith(" ") && oldRemaining && newRemaining) {
				if (rightPath) anchors.add(anchorKey({ path: rightPath, side: "RIGHT", line: right }));
				left++;
				right++;
				oldRemaining--;
				newRemaining--;
			}
			continue;
		}
		if (text.startsWith("diff --git ")) {
			leftPath = "";
			rightPath = "";
		}
		if (text.startsWith("--- a/")) leftPath = text.slice(6).split("\t")[0];
		if (text.startsWith("+++ b/")) rightPath = text.slice(6).split("\t")[0];
		const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
		if (hunk) {
			left = Number(hunk[1]);
			oldRemaining = Number(hunk[2] ?? 1);
			right = Number(hunk[3]);
			newRemaining = Number(hunk[4] ?? 1);
		}
	}
	return anchors;
}

/** @internal */
export function prepareReviewDiff(dir: string, revision: Revision) {
	verifyCheckout(dir, revision);
	const diff = git(dir, [
		"-c",
		"core.quotePath=false",
		"diff",
		"--no-ext-diff",
		"--no-textconv",
		"--no-color",
		"--src-prefix=a/",
		"--dst-prefix=b/",
		"--find-renames",
		"--diff-algorithm=myers",
		"--unified=3",
		revision.mergeBaseSha,
		revision.headSha,
		"--",
	]);
	const bounded = typeof diff.stdout === "string" ? diff.stdout : "";
	if (diff.error && (diff.error as NodeJS.ErrnoException).code !== "ENOBUFS") throw diff.error;
	if (!diff.error && diff.status !== 0) throw new Error("Could not prepare the captured PR diff");
	const limit = 90_000;
	const lineEnd = bounded.length > limit ? bounded.lastIndexOf("\n", limit) : -1;
	const text = bounded.slice(0, lineEnd < 0 ? limit : lineEnd);
	return {
		diff: text,
		anchors: diffAnchors(text),
		complete:
			diff.status === 0 && bounded.length <= limit && !/^Binary files .* differ$/m.test(text),
	};
}

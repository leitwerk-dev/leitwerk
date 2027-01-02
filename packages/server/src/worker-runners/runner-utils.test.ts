import { describe, expect, it, vi } from "vitest";
import { createWorkerUnitTracker } from "./runner-utils.js";
import type { WorkerExitInfo } from "./types.js";

describe("Worker exit observation", () => {
	const ref = { instanceId: "p", workerId: "w", unitId: "u" };
	const normal = { exitCode: 0, signal: null };
	it("replays an exit delivered during registration to a late listener", async () => {
		const track = createWorkerUnitTracker();
		const unsubscribe = vi.fn();
		const unit = track(ref, (complete) => {
			complete(normal);
			return unsubscribe;
		});
		await expect(new Promise((resolve) => unit.onExit(resolve))).resolves.toEqual(normal);
		expect(unsubscribe).toHaveBeenCalledOnce();
	});
	it("fires once per physical unit, coalesces live watches and allows fresh watches after exit", async () => {
		const track = createWorkerUnitTracker();
		let finish!: (info: WorkerExitInfo) => void;
		const unit = track(ref, (complete) => {
			finish = complete;
		});
		const observed = vi.fn();
		unit.onExit(observed);
		const startAnother = vi.fn();
		const adopted = track(ref, startAnother);
		expect(startAnother).not.toHaveBeenCalled();
		finish(normal);
		finish({ exitCode: 1, signal: null });
		await expect(new Promise((resolve) => adopted.onExit(resolve))).resolves.toEqual(normal);
		expect(observed).toHaveBeenCalledExactlyOnceWith(normal);
		track(ref, startAnother);
		expect(startAnother).toHaveBeenCalledOnce();
	});
});

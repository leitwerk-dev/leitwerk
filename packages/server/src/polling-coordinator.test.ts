import { emptyPollResult, type PollResult } from "@leitwerk-dev/process-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPollingCoordinator } from "./polling-coordinator.js";

const registration = {
	id: "work-queue",
	isEnabled: () => true,
	pollInterval: () => "1s",
};

afterEach(() => {
	vi.useRealTimers();
});

function logger() {
	return { warn: vi.fn(), error: vi.fn() };
}

describe("polling coordinator", () => {
	it.each(["throws", "rejects"])("logs once and retries when pollOnce %s", async (mode) => {
		vi.useFakeTimers();
		const log = logger();
		const failure = new Error("remote unavailable");
		const pending = Promise.withResolvers<PollResult>();
		const pollOnce = vi
			.fn(async () => emptyPollResult())
			.mockImplementationOnce(() => {
				if (mode === "throws") throw failure;
				return pending.promise;
			});
		const coordinator = createPollingCoordinator(log);
		coordinator.create({ ...registration, pollOnce });

		try {
			coordinator.start();
			if (mode === "rejects") {
				await vi.advanceTimersByTimeAsync(2_000);
				pending.reject(failure);
			}
			await vi.advanceTimersByTimeAsync(0);
			expect(log.error).toHaveBeenCalledExactlyOnceWith(
				{ pollerId: "work-queue", durationMs: expect.any(Number), err: failure },
				expect.any(String),
			);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(pollOnce).toHaveBeenCalledTimes(2);
		} finally {
			await coordinator.stop();
		}
	});

	it("treats a scheduled read cancelled by shutdown as a clean stop", async () => {
		const log = logger();
		const coordinator = createPollingCoordinator(log);
		coordinator.create({
			...registration,
			pollOnce: (signal) =>
				new Promise<PollResult>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
				}),
		});
		coordinator.start();
		await expect(coordinator.stop()).resolves.toBeUndefined();
		expect(log.error).not.toHaveBeenCalled();
	});

	it("rejects duplicate and late registrations", async () => {
		const coordinator = createPollingCoordinator(logger());
		const poller = { ...registration, pollOnce: async () => emptyPollResult() };
		coordinator.create(poller);
		expect(() => coordinator.create(poller)).toThrow(/work-queue/);
		try {
			coordinator.start();
			expect(() => coordinator.create({ ...poller, id: "github" })).toThrow(/github/);
		} finally {
			await coordinator.stop();
		}
	});

	it.each(["timer", "caller"])("shares and drains a slow poll started by the %s", async (start) => {
		vi.useFakeTimers();
		const log = logger();
		const pending = Promise.withResolvers<PollResult>();
		const result = { ...emptyPollResult(), errors: ["repo#16:launch_failed"] };
		const pollOnce = vi.fn((_signal?: AbortSignal) => pending.promise);
		const coordinator = createPollingCoordinator(log);
		const poller = coordinator.create({ ...registration, pollOnce });
		try {
			if (start === "timer") coordinator.start();
			const first = poller.poll();
			if (start === "caller") coordinator.start();
			const second = poller.poll();
			await vi.advanceTimersByTimeAsync(2_000);
			expect(pollOnce).toHaveBeenCalledTimes(1);
			expect(coordinator.hasRunning()).toBe(true);
			const signal = pollOnce.mock.calls[0][0];
			expect(signal?.aborted).toBe(false);

			const stopped = vi.fn();
			const stopping = coordinator.stop().then(stopped);
			expect(signal?.aborted).toBe(true);
			await vi.advanceTimersByTimeAsync(0);
			expect(stopped).not.toHaveBeenCalled();
			pending.resolve(result);
			await expect(first).resolves.toBe(result);
			await expect(second).resolves.toBe(result);
			await stopping;
			expect(coordinator.hasRunning()).toBe(false);
			if (start === "timer") {
				expect(log.warn).toHaveBeenCalledExactlyOnceWith(
					{ pollerId: "work-queue", durationMs: 2_000, result },
					expect.any(String),
				);
			} else {
				expect(log.warn).not.toHaveBeenCalled();
			}
			await vi.advanceTimersByTimeAsync(2_000);
			expect(pollOnce).toHaveBeenCalledTimes(1);
		} finally {
			pending.resolve(result);
			await coordinator.stop();
		}
	});
});

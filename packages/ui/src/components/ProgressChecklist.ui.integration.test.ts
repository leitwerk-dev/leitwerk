// @vitest-environment jsdom

import type { ProcessStartupSummary } from "@leitwerk-dev/protocol";
import { flushSync, mount, unmount } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import ChronicleStartupHistory from "../chronicle/components/ChronicleStartupHistory.svelte";
import ChronicleTurnProgress from "../chronicle/components/ChronicleTurnProgress.svelte";
import ElapsedTime from "./ElapsedTime.svelte";

const mounted: Array<ReturnType<typeof mount>> = [];

afterEach(async () => {
	await Promise.all(mounted.splice(0).map((component) => unmount(component)));
	document.body.innerHTML = "";
	vi.useRealTimers();
});

describe("Process checklists", () => {
	it("updates elapsed time without new server events and freezes completed timing", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-09-11T00:00:07Z"));
		const target = document.createElement("div");
		document.body.appendChild(target);
		mounted.push(
			mount(ElapsedTime, { target, props: { startedAt: "2026-09-11T00:00:00Z", running: true } }),
		);
		mounted.push(
			mount(ElapsedTime, {
				target,
				props: { startedAt: "2026-09-11T00:00:00Z", endedAt: "2026-09-11T00:00:07Z" },
			}),
		);
		flushSync();
		expect(target.textContent).toContain("7.0s elapsed");
		await vi.advanceTimersByTimeAsync(2000);
		flushSync();
		expect(target.textContent).toContain("9.0s elapsed");
		expect(target.textContent).toContain("7.0s");
		expect(target.querySelector('[aria-live="off"]')).not.toBeNull();
	});

	it("leaves missing historical timing unknown instead of counting forever", () => {
		const target = document.createElement("div");
		mounted.push(mount(ElapsedTime, { target, props: { startedAt: "2026-09-11T00:00:00Z" } }));
		expect(target.textContent).toContain("—");
		expect(target.querySelector('[title="Timing unavailable"]')).not.toBeNull();
	});

	it("preserves step order and states with the same rows in startup and workspace preparation", () => {
		const target = document.createElement("div");
		document.body.appendChild(target);
		const startup: ProcessStartupSummary = {
			authoritativeAttemptId: "start-1",
			recovery: null,
			attempts: [
				{
					startRecordId: "start-1",
					workerLeaseId: null,
					status: "failed",
					startedAt: "2026-09-10T00:00:00Z",
					readyAt: null,
					durationMs: 2_000,
					summary: "Workspace preparation failed.",
					recoveredByStartRecordId: null,
					steps: [
						{ id: "start_worker", label: "Start worker", status: "completed", occurredAt: null },
						{
							id: "connect_worker",
							label: "Connect worker",
							status: "in_progress",
							occurredAt: null,
						},
						{
							id: "prepare_workspace",
							label: "Prepare workspace",
							status: "failed",
							occurredAt: null,
						},
						{
							id: "start_first_turn",
							label: "Start first turn",
							status: "pending",
							occurredAt: null,
						},
					],
				},
			],
		};
		mounted.push(mount(ChronicleStartupHistory, { target, props: { startup } }));
		mounted.push(
			mount(ChronicleTurnProgress, {
				target,
				props: {
					report: {
						title: "LLM workspace preparation",
						steps: startup.attempts[0].steps.map((step) => ({
							id: step.id,
							label: step.label,
							status:
								step.status === "pending" || step.status === "superseded"
									? "incomplete"
									: step.status,
							detail: step.id === "prepare_workspace" ? "Repository unavailable." : undefined,
						})),
					},
				},
			}),
		);

		const lists = [...target.querySelectorAll("ol")];
		expect(lists).toHaveLength(2);
		for (const list of lists) {
			expect([...list.querySelectorAll(".step-label")].map((row) => row.textContent)).toEqual([
				"Start worker",
				"Connect worker",
				"Prepare workspace",
				"Start first turn",
			]);
			expect(
				[...list.querySelectorAll(".status-label")].slice(0, 3).map((row) => row.textContent),
			).toEqual(["Complete", "In progress", "Failed"]);
			expect(list.querySelectorAll('svg[aria-hidden="true"]')).toHaveLength(4);
		}
		expect(target.textContent).toContain("Pending");
		expect(target.textContent).toContain("Incomplete");
		expect(target.textContent).toContain("Workspace preparation failed.");
		expect(target.textContent).toContain("Repository unavailable.");
		const headings = [...target.querySelectorAll("h3, h4")];
		expect(headings.map((heading) => heading.textContent)).toEqual([
			"Process startup failed",
			"LLM workspace preparation",
		]);
		expect(new Set(headings.map((heading) => heading.id)).size).toBe(headings.length);
	});

	it("preserves distinct diagnostics and turn attribution across startup retries and legacy attempts", () => {
		const target = document.createElement("div");
		document.body.appendChild(target);
		const startup: ProcessStartupSummary = {
			authoritativeAttemptId: "start-3",
			recovery: null,
			attempts: [
				{
					startRecordId: "start-1",
					workerLeaseId: "lease-1",
					status: "recovered",
					startedAt: "2026-09-10T00:00:00Z",
					readyAt: null,
					durationMs: null,
					summary: "Legacy startup failure without structured diagnostic.",
					recoveredByStartRecordId: "start-2",
					steps: [],
				},
				{
					startRecordId: "start-2",
					turnId: "implement",
					workerLeaseId: "lease-2",
					status: "recovered",
					startedAt: "2026-09-10T00:02:00Z",
					readyAt: null,
					durationMs: null,
					summary: "Pod failed to schedule due to insufficient memory.",
					recoveredByStartRecordId: "start-3",
					steps: [],
					diagnostic: {
						phase: "scheduling",
						exceptionClass: null,
						providerReason: "Unschedulable",
						retryable: true,
						workerId: "wrk-2",
						workerLeaseId: "lease-2",
						startRecordId: "start-2",
						correlationId: "corr-sched-2",
						failedAt: "2026-09-10T00:02:30Z",
						summary: "Pod failed to schedule due to insufficient memory.",
						podPhase: "Pending",
						podConditions: [
							{
								type: "PodScheduled",
								status: "False",
								reason: "Unschedulable",
								message: "0/3 nodes are available: Insufficient memory.",
							},
						],
					},
				},
				{
					startRecordId: "start-3",
					turnId: "review",
					workerLeaseId: "lease-3",
					status: "failed",
					startedAt: "2026-09-10T00:05:00Z",
					readyAt: null,
					durationMs: null,
					summary: "Container exited due to invalid runtime credentials.",
					recoveredByStartRecordId: null,
					steps: [],
					diagnostic: {
						phase: "container_start",
						exceptionClass: "CrashLoopError",
						providerReason: "CrashLoopBackOff",
						retryable: false,
						workerId: "wrk-3",
						workerLeaseId: "lease-3",
						startRecordId: "start-3",
						correlationId: "corr-crash-3",
						failedAt: "2026-09-10T00:05:45Z",
						summary: "Container exited due to invalid runtime credentials.",
						pvcPhase: "Pending",
						containerStates: [
							{
								containerName: "worker",
								state: "terminated",
								reason: "Error",
								exitCode: 1,
								message: "Credential file rejected.",
							},
						],
						kubernetesEvents: [
							{
								type: "Warning",
								reason: "FailedMount",
								involvedKind: "PersistentVolumeClaim",
								message: "Volume not yet bound.",
								count: 2,
							},
						],
					},
				},
			],
		};

		mounted.push(mount(ChronicleStartupHistory, { target, props: { startup } }));
		flushSync();

		const attempts = [...target.querySelectorAll<HTMLDetailsElement>(".startup-attempt")];
		expect(attempts).toHaveLength(3);

		// Legacy attempt has no structured diagnostic or Kubernetes disclosure.
		expect(attempts[0].open).toBe(false);
		expect(attempts[0].textContent).toContain(
			"Legacy startup failure without structured diagnostic.",
		);
		expect(attempts[0].querySelector('[data-section="startup-diagnostic"]')).toBeNull();
		expect(attempts[0].querySelector('[data-section="startup-k8s-details"]')).toBeNull();

		// Second attempt keeps its own scheduling diagnostic and turnId attribution.
		expect(attempts[1].open).toBe(false);
		expect(attempts[1].querySelector("summary")?.textContent).toContain("Turn implement");
		expect(attempts[1].querySelector('[data-field="startup-diagnostic-phase"]')?.textContent).toBe(
			"Scheduling",
		);
		expect(attempts[1].querySelector('[data-field="startup-diagnostic-reason"]')?.textContent).toBe(
			"Unschedulable",
		);
		expect(
			attempts[1]
				.querySelector('[data-field="startup-diagnostic-correlation-id"]')
				?.textContent?.trim(),
		).toBe("corr-sched-2");
		expect(
			attempts[1]
				.querySelector('[data-field="startup-diagnostic-failed-at"] time')
				?.getAttribute("datetime"),
		).toBe("2026-09-10T00:02:30Z");
		expect(attempts[1].textContent).toContain("Transient");
		const secondK8s = attempts[1].querySelector<HTMLDetailsElement>(
			'[data-section="startup-k8s-details"]',
		);
		expect(secondK8s).not.toBeNull();
		expect(secondK8s?.open).toBe(false);
		secondK8s?.querySelector("summary")?.click();
		flushSync();
		expect(secondK8s?.open).toBe(true);
		expect(secondK8s?.textContent).toContain("PodScheduled=False");
		expect(secondK8s?.textContent).toContain("Insufficient memory.");
		expect(secondK8s?.textContent).not.toContain("CrashLoopBackOff");

		// Third attempt (failed) starts open with its own independent diagnostic and turnId.
		expect(attempts[2].open).toBe(true);
		expect(attempts[2].querySelector("summary")?.textContent).toContain("Turn review");
		expect(attempts[2].querySelector('[data-field="startup-diagnostic-phase"]')?.textContent).toBe(
			"Container start",
		);
		expect(attempts[2].querySelector('[data-field="startup-diagnostic-reason"]')?.textContent).toBe(
			"CrashLoopBackOff",
		);
		expect(
			attempts[2]
				.querySelector('[data-field="startup-diagnostic-correlation-id"]')
				?.textContent?.trim(),
		).toBe("corr-crash-3");
		expect(
			attempts[2]
				.querySelector('[data-field="startup-diagnostic-failed-at"] time')
				?.getAttribute("datetime"),
		).toBe("2026-09-10T00:05:45Z");
		expect(attempts[2].textContent).toContain("Persistent — requires operator intervention");
		const thirdK8s = attempts[2].querySelector<HTMLDetailsElement>(
			'[data-section="startup-k8s-details"]',
		);
		expect(thirdK8s).not.toBeNull();
		expect(thirdK8s?.open).toBe(false);
		thirdK8s?.querySelector("summary")?.click();
		flushSync();
		expect(thirdK8s?.open).toBe(true);
		expect(thirdK8s?.textContent).toContain("Pending");
		expect(thirdK8s?.textContent).toContain("terminated");
		expect(thirdK8s?.textContent).toContain("exit 1");
		expect(thirdK8s?.textContent).toContain("PersistentVolumeClaim");
		expect(thirdK8s?.textContent).toContain("FailedMount");
		expect(thirdK8s?.textContent).toContain("×2");
		expect(thirdK8s?.textContent).not.toContain("PodScheduled=False");
	});
});

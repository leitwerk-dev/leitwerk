import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createDockerWorkerRunner } from "./docker-worker-runner.js";
import { createFakeDockerEngineClient } from "./fake-docker-engine-client.test-helper.js";
import { createExportTestFixture } from "./session-transfer.test-helper.js";
import { type StartWorkerInput, type VolumeRef, WorkerStartDiagnosticError } from "./types.js";
import { buildWorkerUnitLabels } from "./worker-labels.js";

const unusedNamedExporterOptions = {
	serverUrl: "http://leitwerk-server:8080",
	exporterImage: "ghcr.io/example/worker@sha256:abc",
	helperRelays: {
		create() {
			throw new Error("unexpected export helper relay");
		},
	},
};

function startInput(
	overrides: Partial<StartWorkerInput> & Pick<StartWorkerInput, "instanceId" | "workerId">,
	volume: VolumeRef,
): StartWorkerInput {
	return {
		serverEpoch: "epoch-1",
		runnerKind: "isolated",
		image: { reference: "ghcr.io/example/worker:0.1.0" },
		env: { LEITWERK_SERVER_URL: "https://leitwerk-server:8080" },
		volume,
		docker: false,
		...overrides,
	};
}

function bindRunner(hostRoot: string) {
	const engine = createFakeDockerEngineClient();
	const { runner, volume } = createDockerWorkerRunner({
		engine,
		volume: { mode: "bind", hostRoot, mountPath: "/state" },
		defaultNetwork: "leitwerk",
		privateDaemonIsolation: "privileged",
	});
	return { engine, runner, volume };
}

describe("Docker ProcessVolume (bind mode)", () => {
	it("creates a per-process host directory and is idempotent", async () => {
		const hostRoot = mkdtempSync(path.join(tmpdir(), "orch-docker-vol-"));
		try {
			const { volume } = bindRunner(hostRoot);
			const ref = await volume.ensure("proc-1");
			expect(ref.id).toBe(path.join(hostRoot, "proc-1"));
			expect(ref.mountPath).toBe("/state");
			expect(statSync(ref.id).isDirectory()).toBe(true);
			const again = await volume.ensure("proc-1");
			expect(again).toEqual(ref);
		} finally {
			rmSync(hostRoot, { recursive: true, force: true });
		}
	});

	it("keeps the host directory on release (operator-managed retention)", async () => {
		const hostRoot = mkdtempSync(path.join(tmpdir(), "orch-docker-vol-"));
		try {
			const { engine, volume } = bindRunner(hostRoot);
			const ref = await volume.ensure("proc-1");
			await volume.release("proc-1");
			expect(engine.volumesRemoved).toEqual([]);
			expect(statSync(ref.id).isDirectory()).toBe(true);
		} finally {
			rmSync(hostRoot, { recursive: true, force: true });
		}
	});
});

describe("Docker ProcessVolume (named_volume mode)", () => {
	it("ensures and removes a named volume", async () => {
		const engine = createFakeDockerEngineClient();
		const { volume } = createDockerWorkerRunner({
			engine,
			volume: { mode: "named_volume", hostRoot: "/unused", mountPath: "/state" },
			defaultNetwork: "leitwerk",
			...unusedNamedExporterOptions,
		});
		const ref = await volume.ensure("proc-1");
		expect(ref.id).toBe("leitwerk-process-proc-1");
		expect(engine.volumesEnsured).toEqual(["leitwerk-process-proc-1"]);
		await volume.release("proc-1");
		expect(engine.volumesRemoved).toEqual(["leitwerk-process-proc-1"]);
	});
});

describe("Docker named-volume session exporter", () => {
	it("rejects missing helper configuration during runner construction", () => {
		expect(() =>
			createDockerWorkerRunner({
				engine: createFakeDockerEngineClient(),
				volume: { mode: "named_volume", hostRoot: "/unused", mountPath: "/state" },
				defaultNetwork: "leitwerk",
			}),
		).toThrow("Docker named-volume transfer exporter is not configured");
	});

	it.each([
		{ mountPath: "/state", serverCaFile: undefined },
		{ mountPath: "/retained/process", serverCaFile: "/host/server-ca.pem" },
	])("mounts only retained workspace and tree from $mountPath into the helper", async ({
		mountPath,
		serverCaFile,
	}) => {
		const engine = createFakeDockerEngineClient();
		const { manifest, relay } = createExportTestFixture();
		const { exporter, runner, volume } = createDockerWorkerRunner({
			engine,
			volume: { mode: "named_volume", hostRoot: "/unused", mountPath },
			defaultNetwork: "leitwerk",
			serverUrl: "http://leitwerk-server:8080",
			exporterImage: "ghcr.io/example/worker@sha256:abc",
			helperRelays: { create: () => relay },
			serverCaFile,
		});
		const processVolume = await volume.ensure("proc-1");

		await exporter.prepare({
			instanceId: "proc-1",
			manifest,
			limits: { maxEntries: 100, maxLogicalBytes: 1_000, maxCompressedBytes: 1_000 },
		});

		const helper = [...engine.containers.values()].find(
			(record) => record.spec.labels["leitwerk.dev/component"] === "session-export-helper",
		);
		expect(helper?.spec).toMatchObject({
			image: "ghcr.io/example/worker@sha256:abc",
			command: ["node", "/app/packages/session-transfer/dist/session-transfer-helper-cli.js"],
			privileged: false,
		});
		expect(helper?.spec.mounts).toEqual([
			{
				source: processVolume.id,
				target: "/state/workspace",
				volumeSubpath: "workspace",
				readOnly: true,
			},
			{
				source: processVolume.id,
				target: "/state/tree",
				volumeSubpath: "tree",
				readOnly: true,
			},
			...(serverCaFile
				? [{ source: serverCaFile, target: "/leitwerk/server-ca.pem", readOnly: true }]
				: []),
		]);
		expect(helper?.spec.env).toContain("LEITWERK_EXPORT_CREDENTIAL=internal-secret");
		expect(helper?.spec.env.map((entry) => entry.split("=", 1)[0]).sort()).toEqual([
			"LEITWERK_EXPORT_CREDENTIAL",
			"LEITWERK_EXPORT_ID",
			"LEITWERK_EXPORT_SERVER_URL",
			...(serverCaFile ? ["NODE_EXTRA_CA_CERTS"] : []),
		]);
		if (serverCaFile) {
			expect(helper?.spec.env).toContain("NODE_EXTRA_CA_CERTS=/leitwerk/server-ca.pem");
		}
		expect(await runner.list()).toEqual([]);

		await exporter.reconcile();
		expect(engine.containers.size).toBe(0);
	});
});

describe("DockerWorkerRunner.start", () => {
	it("creates and starts a labelled container mounting the process volume", async () => {
		const hostRoot = mkdtempSync(path.join(tmpdir(), "orch-docker-"));
		try {
			const { engine, runner, volume } = bindRunner(hostRoot);
			const vol = await volume.ensure("proc-1");
			const unit = await runner.start(startInput({ instanceId: "proc-1", workerId: "wkr-1" }, vol));

			const record = engine.containers.get(unit.unitId);
			expect(record?.running).toBe(true);
			expect(record?.spec.image).toBe("ghcr.io/example/worker:0.1.0");
			expect(record?.spec.networkMode).toBe("leitwerk");
			expect(record?.spec.mounts).toEqual([{ source: vol.id, target: "/state" }]);
			expect(record?.spec.env).toContain("LEITWERK_SERVER_URL=https://leitwerk-server:8080");
			expect(record?.spec.labels["leitwerk.dev/instance-id"]).toBe("proc-1");
			expect(record?.spec.labels["leitwerk.dev/server-epoch"]).toBe("epoch-1");
			expect(record?.spec.privileged).toBe(false);
			expect(record?.spec.runtime).toBeUndefined();
			expect(record?.spec.env.map((entry) => entry.split("=", 1)[0])).not.toContain(
				"LEITWERK_PRIVATE_DOCKER",
			);
			expect(unit.replacementHandoff).toBe("stop-before-replacement");
		} finally {
			rmSync(hostRoot, { recursive: true, force: true });
		}
	});

	it("marks the container privileged and enables private Docker mode", async () => {
		const hostRoot = mkdtempSync(path.join(tmpdir(), "orch-docker-"));
		try {
			const { engine, runner, volume } = bindRunner(hostRoot);
			const vol = await volume.ensure("proc-1");
			const unit = await runner.start(
				startInput({ instanceId: "proc-1", workerId: "wkr-1", docker: true }, vol),
			);
			const record = engine.containers.get(unit.unitId);
			expect(record?.spec.privileged).toBe(true);
			expect(record?.spec.env).toContain("LEITWERK_PRIVATE_DOCKER=1");
			expect(record?.spec.runtime).toBeUndefined();
		} finally {
			rmSync(hostRoot, { recursive: true, force: true });
		}
	});

	it("applies sysbox-runc without privileged for private Docker", async () => {
		const hostRoot = mkdtempSync(path.join(tmpdir(), "orch-docker-"));
		try {
			const engine = createFakeDockerEngineClient();
			const { runner, volume } = createDockerWorkerRunner({
				engine,
				volume: { mode: "bind", hostRoot, mountPath: "/state" },
				defaultNetwork: "leitwerk",
				privateDaemonIsolation: "sysbox-runc",
			});
			const vol = await volume.ensure("proc-1");
			const unit = await runner.start(
				startInput({ instanceId: "proc-1", workerId: "wkr-1", docker: true }, vol),
			);
			const record = engine.containers.get(unit.unitId);
			expect(record?.spec.privileged).toBe(false);
			expect(record?.spec.runtime).toBe("sysbox-runc");
		} finally {
			rmSync(hostRoot, { recursive: true, force: true });
		}
	});

	it("rejects Docker processes when private daemon isolation is not configured", async () => {
		const hostRoot = mkdtempSync(path.join(tmpdir(), "orch-docker-"));
		try {
			const engine = createFakeDockerEngineClient();
			const { runner, volume } = createDockerWorkerRunner({
				engine,
				volume: { mode: "bind", hostRoot, mountPath: "/state" },
				defaultNetwork: "leitwerk",
			});
			const vol = await volume.ensure("proc-1");
			const error = await runner
				.start(startInput({ instanceId: "proc-1", workerId: "wkr-1", docker: true }, vol))
				.catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(WorkerStartDiagnosticError);
			expect(error).toMatchObject({
				phase: "storage_configuration",
				providerReason: "docker_runtime_unavailable",
				retryable: false,
			});
			expect((error as WorkerStartDiagnosticError).publicDiagnostic).toMatch(
				/docker\.private_daemon is not configured/,
			);
		} finally {
			rmSync(hostRoot, { recursive: true, force: true });
		}
	});

	it("classifies transient vs persistent Docker volume and container start errors", async () => {
		const hostRoot = mkdtempSync(path.join(tmpdir(), "orch-docker-"));
		try {
			const engine = createFakeDockerEngineClient();
			const { runner, volume } = createDockerWorkerRunner({
				engine,
				volume: { mode: "named_volume", namePrefix: "leitwerk-test-", mountPath: "/state" },
				defaultNetwork: "leitwerk",
				...unusedNamedExporterOptions,
			});
			vi.spyOn(engine, "ensureVolume").mockRejectedValueOnce(
				Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }),
			);
			const transientVolError = await volume.ensure("proc-1").catch((cause: unknown) => cause);
			expect(transientVolError).toBeInstanceOf(WorkerStartDiagnosticError);
			expect(transientVolError).toMatchObject({
				phase: "volume_provisioning",
				providerReason: "docker_volume_failed",
				retryable: true,
			});

			const vol = await volume.ensure("proc-1");
			vi.spyOn(engine, "createContainer").mockRejectedValueOnce(
				Object.assign(new Error("503 Service Unavailable"), { statusCode: 503 }),
			);
			const transientStartError = await runner
				.start(startInput({ instanceId: "proc-1", workerId: "wkr-1" }, vol))
				.catch((cause: unknown) => cause);
			expect(transientStartError).toBeInstanceOf(WorkerStartDiagnosticError);
			expect(transientStartError).toMatchObject({
				phase: "container_start",
				providerReason: "docker_container_start_failed",
				retryable: true,
			});

			vi.spyOn(engine, "createContainer").mockRejectedValueOnce(
				Object.assign(new Error("404 No such image"), { statusCode: 404 }),
			);
			const persistentStartError = await runner
				.start(startInput({ instanceId: "proc-1", workerId: "wkr-2" }, vol))
				.catch((cause: unknown) => cause);
			expect(persistentStartError).toBeInstanceOf(WorkerStartDiagnosticError);
			expect(persistentStartError).toMatchObject({
				phase: "container_start",
				providerReason: "docker_container_start_failed",
				retryable: false,
			});
		} finally {
			rmSync(hostRoot, { recursive: true, force: true });
		}
	});

	it("mounts configured server CA read-only and sets NODE_EXTRA_CA_CERTS", async () => {
		const hostRoot = mkdtempSync(path.join(tmpdir(), "orch-docker-"));
		try {
			const engine = createFakeDockerEngineClient();
			const { runner, volume } = createDockerWorkerRunner({
				engine,
				volume: { mode: "bind", hostRoot, mountPath: "/state" },
				defaultNetwork: "leitwerk",
				serverCaFile: "/etc/leitwerk/ca.pem",
			});
			const vol = await volume.ensure("proc-1");
			const unit = await runner.start(startInput({ instanceId: "proc-1", workerId: "wkr-1" }, vol));
			const record = engine.containers.get(unit.unitId);
			expect(record?.spec.mounts).toContainEqual({
				source: "/etc/leitwerk/ca.pem",
				target: "/leitwerk/server-ca.pem",
				readOnly: true,
			});
			expect(record?.spec.env).toContain("NODE_EXTRA_CA_CERTS=/leitwerk/server-ca.pem");
		} finally {
			rmSync(hostRoot, { recursive: true, force: true });
		}
	});

	it("translates resource limits into nanoCpus and memory bytes", async () => {
		const hostRoot = mkdtempSync(path.join(tmpdir(), "orch-docker-"));
		try {
			const { engine, runner, volume } = bindRunner(hostRoot);
			const vol = await volume.ensure("proc-1");
			const unit = await runner.start(
				startInput(
					{ instanceId: "proc-1", workerId: "wkr-1", resources: { cpu: "2", memory: "2Gi" } },
					vol,
				),
			);
			const record = engine.containers.get(unit.unitId);
			expect(record?.spec.nanoCpus).toBe(2_000_000_000);
			expect(record?.spec.memoryBytes).toBe(2 * 1024 ** 3);
		} finally {
			rmSync(hostRoot, { recursive: true, force: true });
		}
	});
});

describe("DockerWorkerRunner.stop", () => {
	it("stops then removes the ephemeral container with a grace timeout and keeps the volume", async () => {
		const hostRoot = mkdtempSync(path.join(tmpdir(), "orch-docker-"));
		try {
			const { engine, runner, volume } = bindRunner(hostRoot);
			const vol = await volume.ensure("proc-1");
			const unit = await runner.start(startInput({ instanceId: "proc-1", workerId: "wkr-1" }, vol));

			await runner.stop(unit, { graceMs: 5_000 });

			expect(engine.stopCalls).toEqual([{ id: unit.unitId, timeoutSeconds: 5 }]);
			expect(engine.removeCalls).toEqual([{ id: unit.unitId, force: true }]);
			expect(engine.containers.has(unit.unitId)).toBe(false);
			expect(engine.volumesRemoved).toEqual([]);
		} finally {
			rmSync(hostRoot, { recursive: true, force: true });
		}
	});

	it("shares concurrent stop operations at the container-removal handoff", async () => {
		const hostRoot = mkdtempSync(path.join(tmpdir(), "orch-docker-"));
		try {
			const { engine, runner, volume } = bindRunner(hostRoot);
			const unit = await runner.start(
				startInput({ instanceId: "proc-1", workerId: "wkr-1" }, await volume.ensure("proc-1")),
			);

			await Promise.all([
				runner.stop(unit, { graceMs: 1_000 }),
				runner.stop(unit, { graceMs: 1_000 }),
			]);

			expect(engine.stopCalls).toHaveLength(1);
			expect(engine.removeCalls).toHaveLength(1);
		} finally {
			rmSync(hostRoot, { recursive: true, force: true });
		}
	});
});

describe("DockerWorkerRunner.list (adoption scan)", () => {
	it("returns only managed running containers without removing discovered units", async () => {
		const hostRoot = mkdtempSync(path.join(tmpdir(), "orch-docker-"));
		try {
			const { engine, runner, volume } = bindRunner(hostRoot);
			const volA = await volume.ensure("proc-current");
			const current = await runner.start(
				startInput(
					{ instanceId: "proc-current", workerId: "wkr-current", serverEpoch: "epoch-2" },
					volA,
				),
			);
			const volB = await volume.ensure("proc-stale");
			const stale = await runner.start(
				startInput(
					{ instanceId: "proc-stale", workerId: "wkr-stale", serverEpoch: "epoch-1" },
					volB,
				),
			);

			engine.seedContainer({
				id: "unrelated",
				labels: { "com.example/role": "db" },
				running: true,
			});
			expect(
				(await runner.list())
					.sort((a, b) => a.workerId.localeCompare(b.workerId))
					.map((unit) => [unit.unitId, unit.instanceId, unit.workerId, unit.observedState]),
			).toEqual([
				[current.unitId, "proc-current", "wkr-current", "running"],
				[stale.unitId, "proc-stale", "wkr-stale", "running"],
			]);
			expect(engine.removeCalls).toEqual([]);
		} finally {
			rmSync(hostRoot, { recursive: true, force: true });
		}
	});
});

describe("DockerWorkerRunner.adopt", () => {
	it("reconnects to a running container discovered after a server restart", async () => {
		const engine = createFakeDockerEngineClient();
		const { runner } = createDockerWorkerRunner({
			engine,
			volume: { mode: "named_volume", hostRoot: "/unused", mountPath: "/state" },
			defaultNetwork: "leitwerk",
			...unusedNamedExporterOptions,
		});
		engine.seedContainer({
			id: "existing-1",
			labels: buildWorkerUnitLabels({
				instanceId: "proc-1",
				workerId: "wkr-1",
				serverEpoch: "epoch-1",
			}),
			running: true,
		});

		const [descriptor] = await runner.list();
		const adopted = await runner.adopt(descriptor);
		expect(adopted.unitId).toBe("existing-1");
		expect(adopted.instanceId).toBe("proc-1");
	});

	it("rejects adopting a container that is no longer running", async () => {
		const engine = createFakeDockerEngineClient();
		const { runner } = createDockerWorkerRunner({
			engine,
			volume: { mode: "named_volume", hostRoot: "/unused", mountPath: "/state" },
			defaultNetwork: "leitwerk",
			...unusedNamedExporterOptions,
		});
		engine.seedContainer({
			id: "existing-1",
			labels: buildWorkerUnitLabels({
				instanceId: "proc-1",
				workerId: "wkr-1",
				serverEpoch: "epoch-1",
			}),
			state: "exited",
		});

		await expect(
			runner.adopt({
				instanceId: "proc-1",
				workerId: "wkr-1",
				unitId: "existing-1",
			}),
		).rejects.toThrow(/not running/);
	});
});

describe("DockerWorkerRunner onExit", () => {
	it("maps a physical container exit into registered listeners", async () => {
		const hostRoot = mkdtempSync(path.join(tmpdir(), "orch-docker-"));
		try {
			const { engine, runner, volume } = bindRunner(hostRoot);
			const vol = await volume.ensure("proc-1");
			const unit = await runner.start(startInput({ instanceId: "proc-1", workerId: "wkr-1" }, vol));
			const onExit = vi.fn();
			unit.onExit(onExit);

			engine.simulateExit(unit.unitId, { statusCode: 137, oomKilled: true, signal: "SIGKILL" });
			await vi.waitFor(() => expect(onExit).toHaveBeenCalledTimes(1));

			expect(onExit).toHaveBeenCalledWith({
				exitCode: 137,
				signal: "SIGKILL",
				oomKilled: true,
			});
		} finally {
			rmSync(hostRoot, { recursive: true, force: true });
		}
	});
});

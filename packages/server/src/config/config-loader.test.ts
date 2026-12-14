import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { testAuthConfig } from "../auth/auth-test-helpers.js";
import {
	applyConfigDefaults,
	getDefaultConfig,
	loadConfig,
	sanitizeConfigForLogging,
	validateConfig,
} from "./config-loader.js";

function validConfig(): ReturnType<typeof getDefaultConfig> {
	const config = getDefaultConfig();
	addTestModelProfiles(config);
	return config;
}

function addTestModelProfiles(config: ReturnType<typeof getDefaultConfig>): void {
	config.pi.default_model_profile = "claude_fast";
	config.pi.model_profiles = [
		{ id: "claude_fast", provider: "test", model_id: "fast" },
		{ id: "local_qwen", provider: "test", model_id: "local" },
	];
}

function kubernetesConfig(): ReturnType<typeof getDefaultConfig> {
	const config = validConfig();
	config.workers.runner = "kubernetes";
	config.worker_runtime_profiles = { generic: { image: "ghcr.io/example/generic:1" } };
	return config;
}

describe("required global model default", () => {
	it.each([
		undefined,
		null,
		"",
		"   ",
		7,
		"missing",
	])("rejects %s without choosing a profile", (value) => {
		const config = validConfig();
		const raw = { ...config, pi: { ...config.pi, default_model_profile: value } };
		expect(validateConfig(raw)).toContainEqual(expect.stringContaining("pi.default_model_profile"));
		const directory = mkdtempSync(path.join(tmpdir(), "leitwerk-model-default-"));
		onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
		const file = path.join(directory, "config.json");
		writeFileSync(file, JSON.stringify(raw));
		expect(loadConfig(file)).toMatchObject({
			ok: false,
			error: expect.stringContaining("pi.default_model_profile"),
		});
	});

	it("requires a configured profile even with an empty catalog", () => {
		const config = validConfig();
		config.pi.model_profiles = [];
		expect(validateConfig(config as unknown as Record<string, unknown>)).toContainEqual(
			expect.stringContaining("Unknown model profile 'claude_fast' at pi.default_model_profile"),
		);
	});

	it("accepts a default other than the first catalog entry", () => {
		const config = validConfig();
		config.pi.default_model_profile = "local_qwen";
		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([]);
	});

	it("does not start with built-in defaults when no configuration file exists", () => {
		const directory = mkdtempSync(path.join(tmpdir(), "leitwerk-model-default-"));
		onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
		expect(loadConfig(path.join(directory, "missing.yaml"))).toMatchObject({
			ok: false,
			error: expect.stringContaining("pi.default_model_profile"),
		});
	});
});

describe("validateConfig", () => {
	it("preserves omitted and empty process skill defaults without checking installation", () => {
		const config = applyConfigDefaults({
			...validConfig(),
			default_skills: ["shared-guidance", "shared-guidance"],
			process_configs: {
				inherited: {},
				replaced: { default_skills: ["review-guidance"] },
				disabled: { default_skills: [] },
			},
		});
		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([]);
		expect(config.default_skills).toEqual(["shared-guidance", "shared-guidance"]);
		expect(config.process_configs?.inherited.default_skills).toBeUndefined();
		expect(config.process_configs?.replaced.default_skills).toEqual(["review-guidance"]);
		expect(config.process_configs?.disabled.default_skills).toEqual([]);
		expect(getDefaultConfig().default_skills).toEqual([]);
	});

	it("applies runner defaults only for the configured runner", () => {
		const localConfig = applyConfigDefaults({ workers: { runner: "local" } });
		expect(localConfig.local_worker).toBeDefined();
		expect(localConfig.docker).toBeUndefined();
		expect(localConfig.kubernetes).toBeUndefined();

		const dockerConfig = applyConfigDefaults({ workers: { runner: "docker" } });
		expect(dockerConfig.docker).toBeDefined();
		expect(dockerConfig.local_worker).toBeUndefined();
		expect(dockerConfig.kubernetes).toBeUndefined();

		const k8sConfig = applyConfigDefaults({ workers: { runner: "kubernetes" } });
		expect(k8sConfig.kubernetes).toBeDefined();
		expect(k8sConfig.docker).toBeUndefined();
		expect(k8sConfig.local_worker).toBeUndefined();
	});

	it.each([
		"",
		" ",
		"../skill",
		"some/skill",
		"a".repeat(85),
		7,
		null,
	])("rejects invalid default skill ID %s at either scope", (id) => {
		for (const extra of [
			{ default_skills: [id] },
			{ process_configs: { demo: { default_skills: [id] } } },
		]) {
			expect(validateConfig({ ...validConfig(), ...extra })).toContainEqual(
				expect.stringContaining("default_skills"),
			);
		}
	});

	it.each(["128Mi", "1Gi", "50Gi", "1.5Gi"])("accepts process storage_size %s", (size) => {
		const config = validConfig();
		config.process_configs = { test_process: { storage_size: size, turn_configs: {} } };
		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([]);
	});

	it.each([
		"",
		"0Gi",
		"-1Gi",
		"1GB",
		"1Gi\n",
		128,
		null,
	])("rejects invalid process storage_size %s", (storage_size) => {
		const config = { ...validConfig(), process_configs: { test_process: { storage_size } } };
		expect(
			validateConfig(config).some((error) =>
				error.includes("process_configs.test_process.storage_size"),
			),
		).toBe(true);
	});

	it("validates the global storage size with the same quantity rules", () => {
		const config = kubernetesConfig();
		if (!config.kubernetes) throw new Error("Missing Kubernetes defaults");
		config.kubernetes.process_volume.size = "0Gi";
		expect(
			validateConfig(config as unknown as Record<string, unknown>).some((error) =>
				error.includes("kubernetes.process_volume.size"),
			),
		).toBe(true);
	});

	it.each([-1, 1.5, "8"])("rejects invalid pre-provision count %s", (count) => {
		const config = kubernetesConfig();
		const raw = {
			...config,
			kubernetes: {
				...config.kubernetes,
				process_volume: { ...config.kubernetes?.process_volume, pre_provision: { count } },
			},
		};
		expect(validateConfig(raw).some((error) => error.includes("pre_provision.count"))).toBe(true);
	});

	it("requires a named StorageClass for pre-provisioning", () => {
		const config = kubernetesConfig();
		if (!config.kubernetes) throw new Error("Missing Kubernetes defaults");
		config.kubernetes.process_volume.pre_provision = { count: 0 };
		delete config.kubernetes.process_volume.storage_class_name;
		expect(validateConfig(config as unknown as Record<string, unknown>)).toContain(
			"kubernetes.process_volume.pre_provision requires an explicit storage_class_name",
		);
		config.kubernetes.process_volume.storage_class_name = "csi-storage";
		expect(
			validateConfig(config as unknown as Record<string, unknown>).filter((error) =>
				error.includes("pre_provision"),
			),
		).toEqual([]);
	});
	it("requires immutable images in every profile only when image preloading is enabled", () => {
		const config = kubernetesConfig();
		if (!config.kubernetes) throw new Error("Missing Kubernetes defaults");
		config.kubernetes.image_preload = { enabled: false };
		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([]);
		config.kubernetes.image_preload.enabled = true;
		expect(validateConfig(config as unknown as Record<string, unknown>)).toContainEqual(
			expect.stringContaining("worker_runtime_profiles.generic.image must be digest-qualified"),
		);
		config.worker_runtime_profiles = {
			generic: { image: `registry.example/worker@sha256:${"a".repeat(64)}` },
		};
		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([]);
		config.worker_runtime_profiles.mutable = { image: "registry.example/worker:latest" };
		expect(validateConfig(config as unknown as Record<string, unknown>)).toContainEqual(
			expect.stringContaining("worker_runtime_profiles.mutable.image must be digest-qualified"),
		);
	});

	it("accepts a valid full config", () => {
		const config = validConfig();
		config.server.host = "0.0.0.0";
		const errors = validateConfig(config as unknown as Record<string, unknown>);
		expect(errors).toEqual([]);
	});

	it("defaults auth.enabled to false", () => {
		expect(validConfig().auth?.enabled).toBe(false);
	});

	it("starts with an empty stock model profile catalog", () => {
		expect(getDefaultConfig().pi.model_profiles).toEqual([]);
		expect(getDefaultConfig().pi.default_model_profile).toBe("");
	});

	it("reports wrong types", () => {
		const errors = validateConfig({
			server: {
				port: "not-a-number",
				websocket: {
					toast_ttl: false,
				},
			},
			workers: {
				resume_on_boot: "yes",
				log_worker_events_to_stdout: "sometimes",
			},
		} as unknown as Record<string, unknown>);
		expect(errors.some((e) => e.includes("server.port"))).toBe(true);
		expect(errors.some((e) => e.includes("server.websocket.toast_ttl"))).toBe(true);
		expect(errors.some((e) => e.includes("workers.resume_on_boot"))).toBe(true);
		expect(errors.some((e) => e.includes("workers.log_worker_events_to_stdout"))).toBe(true);
	});

	it("accepts process Pi prompt template overrides", () => {
		const config = validConfig();
		config.process_configs = {
			test_process: {
				default_model_profile: undefined,
				pi: {
					system_prompt_template: "You are {{role}}",
					append_system_prompt_template: "Always explain your work",
				},
				turn_configs: {
					review: {},
				},
			},
		};

		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([]);
	});

	it("accepts configured worker runtime profiles referenced by components and processes", () => {
		const config = validConfig();
		config.worker_runtime_profiles = {
			generic: { image: "ghcr.io/example/generic:1" },
			node22: { image: "ghcr.io/example/node22:1" },
		};
		config.workers.default_runtime_profile = "generic";
		config.components = {
			frontend: {
				repo: "git@x:fe.git",
				default_branch: "main",
				worker_runtime_profile: "node22",
			},
		};
		config.process_configs = {
			my_process: { turn_configs: {}, worker_runtime_profile: "generic" },
		};

		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([]);
	});

	it("rejects references to unknown worker runtime profiles", () => {
		const config = validConfig();
		config.worker_runtime_profiles = { generic: { image: "ghcr.io/example/generic:1" } };
		config.workers.default_runtime_profile = "missing-default";
		config.components = {
			frontend: {
				repo: "git@x:fe.git",
				default_branch: "main",
				worker_runtime_profile: "missing-component",
			},
		};

		const errors = validateConfig(config as unknown as Record<string, unknown>);
		expect(
			errors.some((e) =>
				e.includes(
					"Unknown worker runtime profile 'missing-default' at workers.default_runtime_profile",
				),
			),
		).toBe(true);
		expect(
			errors.some((e) =>
				e.includes(
					"Unknown worker runtime profile 'missing-component' at components.frontend.worker_runtime_profile",
				),
			),
		).toBe(true);
	});

	it("validates a Docker fallback profile and scoped selector without changing ordinary defaults", () => {
		const config = validConfig();
		config.workers.runner = "kubernetes";
		if (!config.kubernetes) throw new Error("Expected Kubernetes config");
		config.kubernetes.docker = {
			runtime_class_name: "qualified-vm",
			isolation: "virtual-machine",
			process_storage_class_name: "retained-storage",
			worker_runtime_profile: "docker_vm",
			node_selector: { "kubernetes.io/hostname": "vm-worker" },
		};
		expect(validateConfig(config)).toContain(
			"Unknown worker runtime profile 'docker_vm' at kubernetes.docker.worker_runtime_profile",
		);
		config.worker_runtime_profiles = {
			...config.worker_runtime_profiles,
			docker_vm: { image: "registry.test/worker:vm", resources: { limits: { memory: "16Gi" } } },
		};
		expect(validateConfig(config)).toEqual([]);
		config.kubernetes.docker.worker_runtime_profile = "";
		expect(validateConfig(config)).toContainEqual(
			expect.stringContaining("kubernetes.docker.worker_runtime_profile"),
		);
	});

	it("accepts Kubernetes runner config with default runtime profile", () => {
		const config = validConfig();
		config.workers.runner = "kubernetes";
		config.worker_runtime_profiles = {
			generic: {
				image: "ghcr.io/example/leitwerk-worker:1",
				image_pull_policy: "IfNotPresent",
				resources: {
					limits: { cpu: "4", memory: "8Gi" },
				},
			},
		};

		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([]);
	});

	it("accepts incomplete Kubernetes Docker wiring for per-process availability checks", () => {
		const config = kubernetesConfig();
		expect(config.kubernetes).toBeDefined();
		if (config.kubernetes) {
			config.kubernetes.docker = { runtime_class_name: "leitwerk-sysbox" };
		}

		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([]);
	});

	it.each([
		{ isolation: "gvisor" as const },
		{ isolation: "virtual-machine" as const },
		{ gvisor: true },
		{ isolation: "gvisor" as const, gvisor: true },
		{ isolation: "virtual-machine" as const, gvisor: false },
	])("accepts sandbox Docker isolation %j without host_users", (selection) => {
		const config = kubernetesConfig();
		if (!config.kubernetes) throw new Error("Missing Kubernetes config");
		config.kubernetes.docker = {
			runtime_class_name: "qualified-sandbox",
			process_storage_class_name: "docker-process",
			...selection,
		};
		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([]);
	});

	it.each([
		{ isolation: "gvisor", gvisor: false },
		{ isolation: "virtual-machine", gvisor: true },
		{ isolation: "gvisor", host_users: false },
		{ isolation: "virtual-machine", host_users: true },
		{ gvisor: true, host_users: false },
		{ isolation: "host-kernel" },
	])("rejects inconsistent or unknown Docker isolation %j", (docker) => {
		const config = kubernetesConfig();
		const errors = validateConfig({ ...config, kubernetes: { ...config.kubernetes, docker } });
		expect(errors).toContainEqual(expect.stringContaining("kubernetes.docker"));
	});

	it.each([20, 24])("validates Kubernetes Docker names and address-pool prefix %s", (size) => {
		const config = kubernetesConfig();
		expect(config.kubernetes).toBeDefined();
		if (config.kubernetes) {
			config.kubernetes.docker = {
				runtime_class_name: "Invalid_Name",
				host_users: false,
				process_storage_class_name: "-invalid",
				network: {
					bridge_cidr: "192.168.224.1/24",
					address_pools: [{ base: "192.168.232.0/21", size }],
					dns: ["10.96.0.10"],
				},
			};
		}

		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([
			expect.stringContaining("kubernetes.docker.runtime_class_name"),
			expect.stringContaining("kubernetes.docker.process_storage_class_name"),
			...(size < 21 ? [expect.stringContaining("kubernetes.docker.network.address_pools")] : []),
		]);
	});

	it("ignores an unused Kubernetes API URL when running locally", () => {
		const config = validConfig();
		config.workers.runner = "local";
		expect(validateConfig({ ...config, kubernetes: { api_server_url: "" } })).toEqual([]);
	});

	it("rejects Kubernetes runner config before pod creation when required wiring is missing", () => {
		const config = validConfig();
		config.workers.runner = "kubernetes";
		config.worker_runtime_profiles = {};
		expect(config.kubernetes).toBeDefined();
		if (config.kubernetes) {
			config.kubernetes.server_url = "not-a-url";
			config.kubernetes.server_namespace = "Invalid_Namespace";
			config.kubernetes.process_namespace_prefix = "InvalidPrefix";
			config.kubernetes.api_server_url = "not-a-url";
			config.kubernetes.default_worker_runtime_profile = "missing";
		}

		const errors = validateConfig(config as unknown as Record<string, unknown>);
		expect(errors.some((e) => e.includes("kubernetes.server_url"))).toBe(true);
		expect(errors.some((e) => e.includes("kubernetes.server_namespace"))).toBe(true);
		expect(errors.some((e) => e.includes("kubernetes.process_namespace_prefix"))).toBe(true);
		expect(errors.some((e) => e.includes("kubernetes.api_server_url"))).toBe(true);
		expect(errors.some((e) => e.includes("at least one profile"))).toBe(true);
		expect(
			errors.some((e) =>
				e.includes(
					"Unknown worker runtime profile 'missing' at kubernetes.default_worker_runtime_profile",
				),
			),
		).toBe(true);
	});

	it("accepts IPv4 and IPv6 worker Pod host aliases", () => {
		const config = kubernetesConfig();
		expect(config.kubernetes).toBeDefined();
		if (config.kubernetes) {
			config.kubernetes.pod.host_aliases = [
				{ ip: "192.0.2.10", hostnames: ["model-api.example.test", "models.example.test"] },
				{ ip: "2001:db8::10", hostnames: ["model-api-v6.example.test"] },
			];
		}

		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([]);
	});

	it.each([
		[[{ ip: "not-an-ip", hostnames: ["model-api.example.test"] }], "IPv4 or IPv6"],
		[[{ ip: "192.0.2.10", hostnames: [] }], "hostnames"],
		[[{ ip: "192.0.2.10", hostnames: ["Not a hostname"] }], "hostname"],
	] as const)("rejects malformed worker Pod host aliases", (hostAliases, expected) => {
		const config = kubernetesConfig();
		expect(config.kubernetes).toBeDefined();
		if (config.kubernetes) config.kubernetes.pod.host_aliases = hostAliases;

		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([
			expect.stringContaining(expected),
		]);
	});

	it("rejects Kubernetes server namespaces that use the process namespace prefix", () => {
		const config = kubernetesConfig();
		expect(config.kubernetes).toBeDefined();
		if (config.kubernetes) {
			config.kubernetes.server_namespace = "leitwerk-process-system";
			config.kubernetes.process_namespace_prefix = "leitwerk-process-";
		}

		const errors = validateConfig(config as unknown as Record<string, unknown>);
		expect(errors.some((e) => e.includes("must be dedicated"))).toBe(true);
	});

	it("rejects non-positive session snapshot byte limits", () => {
		const config = validConfig();
		config.workers.session_snapshot_max_size_bytes = -1;
		const errors = validateConfig(config as unknown as Record<string, unknown>);
		expect(errors).toContain(
			"workers.session_snapshot_max_size_bytes must be a positive safe integer",
		);
	});

	it("rejects Docker runner config without a worker runtime profile catalog and default", () => {
		const config = validConfig();
		config.worker_runtime_profiles = {};
		config.workers.default_runtime_profile = "";

		const errors = validateConfig(config as unknown as Record<string, unknown>);
		expect(errors).toContain(
			"worker_runtime_profiles must include at least one profile when workers.runner is 'docker'",
		);
		expect(errors).toContain(
			"workers.default_runtime_profile is required when workers.runner is 'docker'",
		);
	});

	it("allows local runner without image/profile selection requirements", () => {
		const config = validConfig();
		config.workers.runner = "local";
		config.worker_runtime_profiles = {};
		config.workers.default_runtime_profile = "";
		config.components = {
			frontend: {
				repo: "git@x:fe.git",
				default_branch: "main",
				worker_runtime_profile: "ignored-locally",
			},
		};

		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([]);
	});

	it("rejects the removed profile-level dind contract", () => {
		const config = validConfig() as unknown as Record<string, unknown>;
		(config.docker as Record<string, unknown>).dind = { privileged: true };
		(config.worker_runtime_profiles as Record<string, unknown>).generic = {
			image: "worker",
			dind: "privileged",
		};
		expect(validateConfig(config)).toEqual([
			"docker.dind was removed; configure docker.private_daemon.isolation",
			"worker_runtime_profiles.generic.dind was removed; declare runtime.docker in process code",
		]);
	});

	it.each([
		"privileged",
		"sysbox-runc",
	] as const)("accepts Docker private daemon isolation %s", (isolation) => {
		const config = validConfig();
		expect(config.docker).toBeDefined();
		if (config.docker) config.docker.private_daemon = { isolation };
		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([]);
	});

	it("rejects unsupported Docker private daemon isolation", () => {
		const config = validConfig() as unknown as Record<string, unknown>;
		(config.docker as Record<string, unknown>).private_daemon = { isolation: "automatic" };
		expect(validateConfig(config)).toContainEqual(
			expect.stringContaining("docker.private_daemon.isolation"),
		);
	});

	it("accepts internal TLS with cert, key, https worker URL, and runner CA file", () => {
		const config = validConfig();
		config.internal_tls = {
			enabled: true,
			cert_file: "/etc/tls/server.crt",
			key_file: "/etc/tls/server.key",
		};
		expect(config.docker).toBeDefined();
		if (config.docker) {
			config.docker.server_url = "https://leitwerk-server:8080";
			config.docker.server_ca_file = "/etc/tls/ca.crt";
		}
		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([]);
	});

	it("rejects internal TLS client CA because worker client certificates are not wired", () => {
		const config = validConfig();
		config.internal_tls = {
			enabled: true,
			cert_file: "/etc/tls/server.crt",
			key_file: "/etc/tls/server.key",
			client_ca_file: "/etc/tls/clients.pem",
		};
		const errors = validateConfig(config as unknown as Record<string, unknown>);
		expect(errors).toContain(
			"internal_tls.client_ca_file is not supported for worker IPC yet; workers do not receive client certificate/key material",
		);
	});

	it("rejects enabled internal TLS missing cert and key files", () => {
		const config = validConfig();
		config.internal_tls = { enabled: true };
		const errors = validateConfig(config as unknown as Record<string, unknown>);
		expect(errors.some((e) => e.includes("internal_tls.cert_file is required"))).toBe(true);
		expect(errors.some((e) => e.includes("internal_tls.key_file is required"))).toBe(true);
	});

	it("ignores internal TLS file requirements when disabled", () => {
		const config = validConfig();
		config.internal_tls = { enabled: false };
		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([]);
	});

	it("rejects production worker TLS when the runner URL is not https or CA-backed", () => {
		const config = validConfig();
		config.internal_tls = {
			enabled: true,
			cert_file: "/etc/tls/server.crt",
			key_file: "/etc/tls/server.key",
		};

		const errors = validateConfig(config as unknown as Record<string, unknown>);
		expect(errors).toContain("docker.server_url must use https when internal_tls.enabled is true");
		expect(errors).toContain(
			"docker.server_ca_file is required when internal_tls.enabled is true and workers.runner is 'docker'",
		);
	});

	it("accepts Kubernetes internal TLS when the in-cluster URL is https and a CA file is configured", () => {
		const config = kubernetesConfig();
		config.internal_tls = {
			enabled: true,
			cert_file: "/etc/tls/server.crt",
			key_file: "/etc/tls/server.key",
		};
		expect(config.kubernetes).toBeDefined();
		if (config.kubernetes) {
			config.kubernetes.server_url =
				"https://leitwerk-server.leitwerk-system.svc.cluster.local:8080";
			config.kubernetes.server_ca_file = "/etc/tls/ca.crt";
		}

		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([]);
	});

	it("rejects https worker URLs when the internal listener is not serving TLS", () => {
		const config = validConfig();
		expect(config.docker).toBeDefined();
		if (config.docker) {
			config.docker.server_url = "https://leitwerk-server:8080";
		}

		const errors = validateConfig(config as unknown as Record<string, unknown>);
		expect(errors).toContain("docker.server_url must use http when internal_tls.enabled is false");
	});

	it("accepts pi retry overrides that defer provider timeout and retry count to SDK defaults", () => {
		const config = validConfig();
		config.pi.retry = {
			enabled: true,
			max_retries: 2,
			base_delay: "3s",
			provider: {
				timeout: null,
				max_retries: null,
				max_retry_delay: "90s",
			},
		};

		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([]);
	});

	it.each([
		["pi", "process_dir", "pi.process_dir was renamed to pi.agent_dir; move the configured value"],
		[
			"local_worker",
			"process_volume_root",
			"local_worker.process_volume_root was removed; remove the key because local workers use storage.process_workspaces_dir and storage.tree_files_dir directly",
		],
	] as const)("rejects legacy %s.%s with migration guidance", (section, key, message) => {
		const config = validConfig() as unknown as Record<string, unknown>;
		(config[section] as Record<string, unknown>)[key] = "legacy-value";

		expect(validateConfig(config)).toContain(message);
	});

	it("rejects directly configured skills with repository migration guidance", () => {
		const config = validConfig() as unknown as Record<string, unknown>;
		config.skills = [{ id: "review", source: { kind: "local", path: "../shared-skills/review" } }];

		expect(validateConfig(config)).toContain(
			"skills was removed; configure Git sources through skill_repositories",
		);
	});

	it("accepts a configured process title generation model profile and retry policy", () => {
		const config = validConfig();
		addTestModelProfiles(config);
		config.pi.process_title_generation.model_profile = "claude_fast";
		config.pi.process_title_generation.retry = {
			max_attempts: 4,
			base_delay: "3s",
			max_delay: "2m",
		};

		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([]);
	});

	it("accepts model profiles that omit thinking_level", () => {
		const config = validConfig();
		config.pi.model_profiles = [
			{
				id: "title_fast",
				provider: "lmstudio",
				model_id: "qwen3.6-35b-a3b",
			},
		];
		config.pi.default_model_profile = "title_fast";
		config.pi.process_title_generation.model_profile = "title_fast";

		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([]);
	});

	it("accepts string provider_options and rejects non-string values", () => {
		const config = validConfig();
		config.pi.model_profiles = [
			{
				id: "claude_fast",
				provider: "provider",
				model_id: "model",
				provider_options: { preferred_account: "team" },
			},
		];
		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([]);

		(config.pi.model_profiles[0]?.provider_options as Record<string, unknown>).preferred_account =
			4;
		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual(
			expect.arrayContaining([
				expect.stringContaining("pi.model_profiles[0].provider_options.preferred_account"),
			]),
		);
	});

	it("rejects non-string thinking_level values when specified", () => {
		const errors = validateConfig({
			pi: {
				agent_dir: "~/.pi/leitwerk",
				process_title_generation: {
					model_profile: null,
					retry: {
						max_attempts: 6,
						base_delay: "5s",
						max_delay: "5m",
					},
				},
				retry: {
					enabled: true,
					max_retries: 3,
					base_delay: "2s",
					provider: {
						timeout: null,
						max_retries: null,
						max_retry_delay: "60s",
					},
				},
				model_profiles: [
					{
						id: "title_fast",
						provider: "lmstudio",
						model_id: "qwen3.6-35b-a3b",
						thinking_level: 123,
					},
				],
			},
		} as unknown as Record<string, unknown>);

		expect(errors.some((error) => error.includes("pi.model_profiles[0].thinking_level"))).toBe(
			true,
		);
	});

	it("rejects an invalid process title generation retry policy", () => {
		const config = validConfig();
		config.pi.process_title_generation.retry.max_attempts = 0;

		const errors = validateConfig(config as unknown as Record<string, unknown>);
		expect(
			errors.some((error) => error.includes("pi.process_title_generation.retry.max_attempts")),
		).toBe(true);
	});

	it("rejects an unknown process title generation model profile", () => {
		const config = validConfig();
		config.pi.process_title_generation.model_profile = "missing_profile";

		const errors = validateConfig(config as unknown as Record<string, unknown>);
		expect(
			errors.some((error) => error.includes("pi.process_title_generation.model_profile")),
		).toBe(true);
	});

	it("rejects a blank process title generation model profile", () => {
		const config = validConfig();
		config.pi.process_title_generation.model_profile = "";

		const errors = validateConfig(config as unknown as Record<string, unknown>);
		expect(
			errors.some((error) =>
				error.includes("pi.process_title_generation.model_profile must be a non-empty string"),
			),
		).toBe(true);
	});

	it("accepts valid allowed_model_profiles", () => {
		const config = validConfig();
		addTestModelProfiles(config);
		config.process_configs = {
			test_process: {
				allowed_model_profiles: ["claude_fast", "local_qwen"],
				default_model_profile: "local_qwen",
				turn_configs: {},
			},
		};

		const errors = validateConfig(config as unknown as Record<string, unknown>);
		expect(errors).toEqual([]);
	});

	it("rejects empty allowed_model_profiles array", () => {
		const config = validConfig();
		config.process_configs = {
			test_process: {
				allowed_model_profiles: [],
				turn_configs: {},
			},
		};

		const errors = validateConfig(config as unknown as Record<string, unknown>);
		expect(
			errors.some((e) =>
				e.includes("process_configs.test_process.allowed_model_profiles must not be empty"),
			),
		).toBe(true);
	});

	it("rejects unknown profile in allowed_model_profiles", () => {
		const config = validConfig();
		addTestModelProfiles(config);
		config.process_configs = {
			test_process: {
				allowed_model_profiles: ["claude_fast", "unknown_profile"],
				turn_configs: {},
			},
		};

		const errors = validateConfig(config as unknown as Record<string, unknown>);
		expect(
			errors.some(
				(e) =>
					e.includes("Unknown model profile 'unknown_profile'") &&
					e.includes("allowed_model_profiles"),
			),
		).toBe(true);
	});

	it("accepts an inherited default_model_profile outside allowed_model_profiles", () => {
		const config = validConfig();
		addTestModelProfiles(config);
		config.process_configs = {
			test_process: {
				allowed_model_profiles: ["local_qwen"],
				default_model_profile: "claude_fast",
				turn_configs: {},
			},
		};

		const errors = validateConfig(config as unknown as Record<string, unknown>);
		expect(errors).toEqual([]);
	});

	it("accepts an inherited turn model_profile outside allowed_model_profiles", () => {
		const config = validConfig();
		addTestModelProfiles(config);
		config.process_configs = {
			test_process: {
				allowed_model_profiles: ["local_qwen"],
				default_model_profile: "local_qwen",
				turn_configs: {
					some_turn: {
						model_profile: "claude_fast",
					},
				},
			},
		};

		const errors = validateConfig(config as unknown as Record<string, unknown>);
		expect(errors).toEqual([]);
	});

	it("accepts removed inherited process and turn defaults", () => {
		const config = validConfig();
		addTestModelProfiles(config);
		config.process_configs = {
			test_process: {
				default_model_profile: "removed",
				turn_configs: { some_turn: { model_profile: "removed" } },
			},
		};

		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([]);
	});

	it("keeps watcher configuration opaque until its extension source validates it", () => {
		const config = validConfig();
		config.process_configs = {
			poem_creator_process: {
				turn_configs: {},
				watchers: {
					create_poem: {
						custom_source_field: "extension-owned",
					} as never,
				},
			},
		};

		expect(validateConfig(config as unknown as Record<string, unknown>)).toEqual([]);
	});
});

describe("auth config validation", () => {
	function errorsFor(config: ReturnType<typeof getDefaultConfig>): string[] {
		addTestModelProfiles(config);
		return validateConfig(config as unknown as Record<string, unknown>);
	}

	function expectErrorContaining(errors: readonly string[], ...parts: string[]): void {
		expect(errors.some((error) => parts.every((part) => error.includes(part)))).toBe(true);
	}

	it("accepts a single Identity OIDC provider", () => {
		expect(errorsFor(testAuthConfig({ auth: { allowlist: [] } }))).toEqual([]);
	});

	it("accepts GitHub OAuth with organization membership authorization", () => {
		const config = validConfig();
		config.server.base_url = "https://leitwerk.example.test";
		config.auth = {
			enabled: true,
			providers: [
				{
					id: "github",
					kind: "oauth2",
					client_id: "client",
					client_secret: "secret",
					organization: "leitwerk-dev",
				},
			],
		};

		expect(errorsFor(config)).toEqual([]);
	});

	it("does not enable or validate provider wiring unless auth.enabled is true", () => {
		const config = testAuthConfig({
			baseUrl: "http://leitwerk.example.test",
			provider: {
				issuer: "http://identity.example.test",
				redirect_uri: "http://leitwerk.example.test/auth/callback",
			},
		});
		if (config.auth) delete config.auth.enabled;

		expect(errorsFor(config)).toEqual([]);
	});

	it("fails closed for enabled auth without a configured provider", () => {
		const errors = errorsFor(testAuthConfig({ auth: { providers: [] } }));

		expectErrorContaining(errors, "auth.providers", "one authentication provider");
	});

	it("rejects invalid auth provider URLs", () => {
		const errors = errorsFor(
			testAuthConfig({
				provider: { issuer: "not a url", redirect_uri: "/auth/callback" },
			}),
		);

		expectErrorContaining(errors, "auth.providers[0].issuer", "absolute https URL");
		expectErrorContaining(errors, "auth.providers[0].redirect_uri", "absolute https URL");
	});

	it("rejects relative server base URLs", () => {
		const config = validConfig();
		config.server.base_url = "/leitwerk";

		expectErrorContaining(errorsFor(config), "server.base_url", "absolute http(s) URL");
	});

	it("requires https URLs when auth is enabled", () => {
		const errors = errorsFor(
			testAuthConfig({
				baseUrl: "http://leitwerk.example.test",
				provider: {
					issuer: "http://identity.example.test",
					redirect_uri: "http://leitwerk.example.test/auth/callback",
				},
			}),
		);

		expectErrorContaining(errors, "server.base_url", "https");
		expectErrorContaining(errors, "auth.providers[0].issuer", "absolute https URL");
		expectErrorContaining(errors, "auth.providers[0].redirect_uri", "absolute https URL");
	});

	it.each([
		["localhost", "http://localhost:8080", "http://localhost:3000"],
		["IPv4 loopback", "http://127.0.0.1:8080", "http://127.0.0.1:3000"],
		["IPv6 loopback", "http://[::1]:8080", "http://[::1]:3000"],
	])("accepts %s http URLs when auth is enabled", (_name, baseUrl, issuer) => {
		expect(
			errorsFor(
				testAuthConfig({
					baseUrl,
					provider: { issuer, redirect_uri: new URL("/auth/callback", baseUrl).toString() },
				}),
			),
		).toEqual([]);
	});

	it("rejects invalid auth session durations", () => {
		const errors = errorsFor(testAuthConfig({ session: { ttl: "soon" } }));

		expectErrorContaining(errors, "auth.session.ttl", "positive duration");
	});
});

describe("sanitizeConfigForLogging", () => {
	it("redacts sensitive values and keeps non-sensitive fields readable", () => {
		const config = validConfig();
		config.notifications.all.url = "https://hooks.example.test/all";
		config.notifications.squad.routes.backend = {
			url: "https://hooks.example.test/backend",
		};
		config.auth = {
			enabled: true,
			providers: [
				{
					id: "identity",
					kind: "oidc",
					issuer: "https://identity.example.test",
					client_id: "client",
					client_secret: "secret-token",
				},
			],
			allowlist: ["alice"],
		};
		config.extensions = {
			ticket: {
				url: "https://ticket.example.test",
				api_token: "secret-token",
			},
			chatops: {
				webhook: {
					url: "https://hooks.example.test/chatops",
				},
			},
		};

		const sanitized = sanitizeConfigForLogging(config) as Record<string, unknown>;
		const notifications = sanitized.notifications as Record<string, unknown>;
		const auth = sanitized.auth as Record<string, unknown>;
		const authProviders = auth.providers as Array<Record<string, unknown>>;
		const extensions = sanitized.extensions as Record<string, unknown>;
		const allChannel = notifications.all as Record<string, unknown>;
		const squad = notifications.squad as Record<string, unknown>;
		const squadRoutes = squad.routes as Record<string, unknown>;
		const ticket = extensions.ticket as Record<string, unknown>;
		const chatops = extensions.chatops as Record<string, unknown>;

		expect((sanitized.server as Record<string, unknown>).base_url).toBe("http://127.0.0.1:8080");
		expect(authProviders[0]?.issuer).toBe("https://identity.example.test");
		expect(authProviders[0]?.client_secret).toBe("<redacted>");
		expect(allChannel.url).toBe("<redacted>");
		expect((squadRoutes.backend as Record<string, unknown>).url).toBe("<redacted>");
		expect(ticket.url).toBe("https://ticket.example.test");
		expect(ticket.api_token).toBe("<redacted>");
		expect(chatops.webhook).toBe("<redacted>");
	});
});

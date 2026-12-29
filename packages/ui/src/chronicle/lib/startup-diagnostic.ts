import {
	formatProcessIdentifier,
	type WorkerStartupDiagnostic,
	type WorkerStartupFailurePhase,
} from "@leitwerk-dev/domain";

const STARTUP_FAILURE_PHASE_LABELS: Record<WorkerStartupFailurePhase, string> = {
	runtime_profile_selection: "Runtime profile selection",
	storage_configuration: "Storage configuration",
	namespace_setup: "Namespace setup",
	image_pull_secret_sync: "Image pull secret sync",
	server_ca_sync: "Server CA sync",
	service_account_setup: "Service account setup",
	volume_provisioning: "Volume provisioning",
	pod_creation: "Pod creation",
	scheduling: "Scheduling",
	volume_attachment: "Volume attachment",
	image_pull: "Image pull",
	container_start: "Container start",
	worker_connect: "Worker connection",
	workspace_preparation: "Workspace preparation",
	bootstrap: "Worker bootstrap",
	unknown: "Unknown phase",
};

/** Format a worker startup failure phase into plain operator-facing language. @internal */
export function formatStartupFailurePhase(phase: WorkerStartupFailurePhase | string): string {
	if (Object.hasOwn(STARTUP_FAILURE_PHASE_LABELS, phase)) {
		return STARTUP_FAILURE_PHASE_LABELS[phase as WorkerStartupFailurePhase];
	}
	return formatProcessIdentifier(phase) || "Unknown phase";
}

/** Format retryability guidance for a worker startup diagnostic. @internal */
export function formatStartupRetryability(retryable: boolean): string {
	return retryable
		? "Transient — eligible for automatic retry"
		: "Persistent — requires operator intervention";
}

/** Return true when a diagnostic includes any structured Kubernetes evidence. @internal */
export function hasKubernetesDiagnostics(diagnostic: WorkerStartupDiagnostic): boolean {
	return Boolean(
		diagnostic.podPhase?.trim() ||
			diagnostic.pvcPhase?.trim() ||
			(diagnostic.podConditions && diagnostic.podConditions.length > 0) ||
			(diagnostic.containerStates && diagnostic.containerStates.length > 0) ||
			(diagnostic.kubernetesEvents && diagnostic.kubernetesEvents.length > 0),
	);
}

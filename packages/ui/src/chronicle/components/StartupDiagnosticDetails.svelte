<script lang="ts">
import type { WorkerStartupDiagnostic } from "@leitwerk-dev/domain";
import {
	formatStartupFailurePhase,
	formatStartupRetryability,
	hasKubernetesDiagnostics,
} from "../lib/startup-diagnostic.js";

interface Props {
	diagnostic: WorkerStartupDiagnostic;
	turnId?: string | null;
	showFailedAt?: boolean;
}

let { diagnostic, turnId = null, showFailedAt = false }: Props = $props();

const hasK8sDetails = $derived(hasKubernetesDiagnostics(diagnostic));
const phaseLabel = $derived(formatStartupFailurePhase(diagnostic.phase));
const retryabilityLabel = $derived(formatStartupRetryability(diagnostic.retryable));
const validFailedAt = $derived(
	showFailedAt && diagnostic.failedAt && Number.isFinite(Date.parse(diagnostic.failedAt))
		? diagnostic.failedAt
		: null,
);
const podConditions = $derived(diagnostic.podConditions ?? []);
const containerStates = $derived(diagnostic.containerStates ?? []);
const kubernetesEvents = $derived(diagnostic.kubernetesEvents ?? []);
const providerReason = $derived(diagnostic.providerReason?.trim() || null);
const correlationId = $derived(diagnostic.correlationId?.trim() || null);
const podPhase = $derived(diagnostic.podPhase?.trim() || null);
const pvcPhase = $derived(diagnostic.pvcPhase?.trim() || null);
</script>

<div class="startup-diagnostic" data-section="startup-diagnostic">
	<dl class="diagnostic-meta" data-section="startup-diagnostic-meta">
		<div class="meta-item">
			<dt>Phase</dt>
			<dd data-field="startup-diagnostic-phase">{phaseLabel}</dd>
		</div>
		{#if providerReason}
			<div class="meta-item">
				<dt>Provider reason</dt>
				<dd class="mono" data-field="startup-diagnostic-reason">{providerReason}</dd>
			</div>
		{/if}
		<div class="meta-item">
			<dt>Retryability</dt>
			<dd
				class="retryability"
				class:is-transient={diagnostic.retryable}
				class:is-persistent={!diagnostic.retryable}
				data-field="startup-diagnostic-retryability"
				data-retryable={diagnostic.retryable ? "true" : "false"}
			>
				{retryabilityLabel}
			</dd>
		</div>
		{#if turnId}
			<div class="meta-item">
				<dt>Turn</dt>
				<dd class="mono" data-field="startup-diagnostic-turn-id">{turnId}</dd>
			</div>
		{/if}
		{#if validFailedAt}
			<div class="meta-item">
				<dt>Failed at</dt>
				<dd data-field="startup-diagnostic-failed-at">
					<time datetime={validFailedAt} title={new Date(validFailedAt).toISOString()}>
						{new Date(validFailedAt).toLocaleString()}
					</time>
				</dd>
			</div>
		{/if}
		{#if correlationId}
			<div class="meta-item">
				<dt>Correlation ID</dt>
				<dd class="mono correlation-id" data-field="startup-diagnostic-correlation-id">
					{correlationId}
				</dd>
			</div>
		{/if}
	</dl>

	{#if hasK8sDetails}
		<details class="k8s-details" data-section="startup-k8s-details">
			<summary>
				<span>Kubernetes details</span>
				<svg class="detail-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
					<path d="m6 9 6 6 6-6" />
				</svg>
			</summary>
			<div class="k8s-body">
				{#if podPhase || pvcPhase}
					<dl class="k8s-phases">
						{#if podPhase}
							<div class="meta-item">
								<dt>Pod phase</dt>
								<dd class="mono" data-field="startup-pod-phase">{podPhase}</dd>
							</div>
						{/if}
						{#if pvcPhase}
							<div class="meta-item">
								<dt>PVC phase</dt>
								<dd class="mono" data-field="startup-pvc-phase">{pvcPhase}</dd>
							</div>
						{/if}
					</dl>
				{/if}

				{#if podConditions.length > 0}
					<div class="k8s-group" data-section="startup-pod-conditions">
						<p class="k8s-section-label">Pod conditions</p>
						<ul>
							{#each podConditions as condition, index (`${condition.type}-${index}`)}
								<li>
									<span class="item-head">
										<span class="mono">{condition.type}={condition.status}</span>
										{#if condition.reason}<span class="item-reason">{condition.reason}</span>{/if}
									</span>
									{#if condition.message}<span class="item-message">{condition.message}</span>{/if}
									{#if condition.lastTransitionTime && Number.isFinite(Date.parse(condition.lastTransitionTime))}
										<time
											class="item-time"
											datetime={condition.lastTransitionTime}
											title={new Date(condition.lastTransitionTime).toISOString()}
										>
											{new Date(condition.lastTransitionTime).toLocaleString()}
										</time>
									{/if}
								</li>
							{/each}
						</ul>
					</div>
				{/if}

				{#if containerStates.length > 0}
					<div class="k8s-group" data-section="startup-container-states">
						<p class="k8s-section-label">Container states</p>
						<ul>
							{#each containerStates as container, index (`${container.containerName}-${container.state}-${index}`)}
								<li>
									<span class="item-head">
										<span class="mono">{container.containerName}</span>
										<span class="state-label">{container.state}</span>
										{#if container.reason}<span class="item-reason">{container.reason}</span>{/if}
										{#if container.exitCode !== undefined && container.exitCode !== null}
											<span class="mono item-exit">exit {container.exitCode}</span>
										{/if}
									</span>
									{#if container.message}<span class="item-message">{container.message}</span>{/if}
								</li>
							{/each}
						</ul>
					</div>
				{/if}

				{#if kubernetesEvents.length > 0}
					<div class="k8s-group" data-section="startup-k8s-events">
						<p class="k8s-section-label">Kubernetes events</p>
						<ul>
							{#each kubernetesEvents as event, index (`${event.involvedKind ?? "event"}-${event.reason}-${index}`)}
								<li>
									<span class="item-head">
										{#if event.involvedKind}<span class="mono">{event.involvedKind}</span>{/if}
										{#if event.type}<span class="state-label">{event.type}</span>{/if}
										<span class="item-reason">{event.reason}</span>
										{#if event.count && event.count > 1}<span class="mono item-count">×{event.count}</span>{/if}
									</span>
									{#if event.message}<span class="item-message">{event.message}</span>{/if}
									{#if event.lastObservedAt && Number.isFinite(Date.parse(event.lastObservedAt))}
										<time
											class="item-time"
											datetime={event.lastObservedAt}
											title={new Date(event.lastObservedAt).toISOString()}
										>
											{new Date(event.lastObservedAt).toLocaleString()}
										</time>
									{/if}
								</li>
							{/each}
						</ul>
					</div>
				{/if}
			</div>
		</details>
	{/if}
</div>

<style>
	.startup-diagnostic {
		display: grid;
		gap: 10px;
		min-width: 0;
	}

	.diagnostic-meta,
	.k8s-phases {
		display: flex;
		flex-wrap: wrap;
		gap: 8px 18px;
		margin: 0;
		padding: 8px 10px;
		border: 1px solid var(--chronicle-border);
		border-radius: 6px;
		background: var(--chronicle-card-surface);
	}

	.meta-item {
		display: grid;
		gap: 2px;
		min-width: 0;
	}

	dt {
		margin: 0;
		font-size: var(--type-label);
		font-weight: 600;
		color: var(--chronicle-text-faint);
	}

	dd {
		margin: 0;
		font-size: var(--type-caption);
		line-height: 1.45;
		color: var(--chronicle-text);
		overflow-wrap: anywhere;
	}

	.mono {
		font-family: var(--font-mono, monospace);
		font-variant-numeric: tabular-nums;
	}

	.correlation-id {
		user-select: all;
	}

	.retryability.is-transient {
		color: var(--chronicle-attention);
		font-weight: 600;
	}

	.retryability.is-persistent {
		color: var(--chronicle-danger-text);
		font-weight: 600;
	}

	.k8s-details {
		color: var(--chronicle-text-muted);
		font-size: var(--type-caption);
		min-width: 0;
	}

	summary {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		width: fit-content;
		cursor: pointer;
		font-weight: 600;
		color: var(--chronicle-text-muted);
		list-style: none;
	}

	summary::-webkit-details-marker {
		display: none;
	}

	summary:hover {
		color: var(--chronicle-text);
	}

	summary:focus-visible {
		outline: 2px solid var(--chronicle-accent);
		outline-offset: 3px;
		border-radius: 4px;
	}

	.detail-chevron {
		flex-shrink: 0;
		transition: transform var(--duration-fast) var(--ease-out-quart);
	}

	.k8s-details[open] .detail-chevron {
		transform: rotate(180deg);
	}

	.k8s-body {
		display: grid;
		gap: 10px;
		min-width: 0;
		margin-top: 8px;
		padding: 10px;
		border: 1px solid var(--chronicle-border);
		border-radius: 6px;
		background: var(--chronicle-panel-muted);
		color: var(--chronicle-text);
	}

	.k8s-phases {
		padding: 0;
		border: 0;
		background: transparent;
	}

	.k8s-group {
		display: grid;
		gap: 6px;
		min-width: 0;
	}

	.k8s-section-label {
		margin: 0;
		font-size: var(--type-label);
		font-weight: 700;
		color: var(--chronicle-text-muted);
	}

	ul {
		display: grid;
		gap: 6px;
		margin: 0;
		padding: 0;
		list-style: none;
	}

	li {
		display: grid;
		gap: 2px;
		padding: 6px 8px;
		border: 1px solid var(--chronicle-border);
		border-radius: 6px;
		background: var(--chronicle-card-surface);
		min-width: 0;
	}

	.item-head {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 4px 8px;
		font-size: var(--type-caption);
		line-height: 1.4;
		overflow-wrap: anywhere;
	}

	.state-label,
	.item-exit,
	.item-count {
		color: var(--chronicle-text-muted);
	}

	.item-reason {
		font-weight: 600;
		color: var(--chronicle-text);
	}

	.item-message {
		color: var(--chronicle-text-muted);
		font-size: var(--type-caption);
		line-height: 1.45;
		overflow-wrap: anywhere;
	}

	.item-time {
		color: var(--chronicle-text-faint);
		font-size: var(--type-label);
		font-variant-numeric: tabular-nums;
	}

	@media (max-width: 540px) {
		.diagnostic-meta {
			gap: 8px 12px;
			padding: 8px;
		}

		.k8s-body {
			padding: 8px;
		}
	}
</style>

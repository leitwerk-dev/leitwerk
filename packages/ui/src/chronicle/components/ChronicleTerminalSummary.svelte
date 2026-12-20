<script lang="ts">
import {
	formatRelativeTime,
	getProcessTerminalHeading,
	getProcessTerminalIcon,
	type ProcessTerminalStatus,
} from "../../lib/format.js";

function terminalStateCopy(status: ProcessTerminalStatus): string {
	return status === "completed"
		? "All planned work for this process is finished."
		: "This process was stopped before any further turns could run.";
}

interface Props {
	status: ProcessTerminalStatus;
	updatedAt: string;
	anchorId?: string | null;
	isFocused?: boolean;
}

let { status, updatedAt, anchorId = null, isFocused = false }: Props = $props();
</script>

<section
	id={anchorId ?? undefined}
	class="terminal-summary"
	class:is-completed={status === "completed"}
	class:is-aborted={status === "aborted"}
	class:is-focused={isFocused}
	data-section="chronicle-terminal-state"
	data-terminal-status={status}
	data-anchor-id={anchorId ?? undefined}
>
	<div class="terminal-copy">
		<div class="terminal-heading-row">
			<span class="terminal-state-mark" aria-hidden="true">{getProcessTerminalIcon(status)}</span>
			<h3>{getProcessTerminalHeading(status)} · {formatRelativeTime(updatedAt)}</h3>
		</div>
		<p class="terminal-description">{terminalStateCopy(status)}</p>
	</div>
</section>

<style>
	.terminal-summary {
		--terminal-aborted: var(--chronicle-aborted, #8a6044);
		--terminal-tone: var(--chronicle-success);

		position: relative;
		display: flex;
		flex-direction: column;
		gap: var(--space-md);
		margin-top: var(--space-xs);
		padding: 14px 16px;
		border: 1px solid color-mix(in srgb, var(--terminal-tone) 24%, var(--chronicle-border));
		border-radius: var(--radius-sm);
		background: color-mix(in srgb, white 95%, var(--terminal-tone) 5%);
		scroll-margin-top: var(--space-xl);
	}

	.terminal-summary.is-focused {
		border-color: color-mix(in srgb, var(--terminal-tone) 48%, var(--chronicle-border));
	}

	.terminal-summary.is-aborted {
		--terminal-tone: var(--terminal-aborted);
	}

	.terminal-copy {
		display: flex;
		flex-direction: column;
		gap: var(--space-2xs);
		min-width: 0;
	}

	.terminal-heading-row {
		display: flex;
		align-items: center;
		gap: var(--space-xs);
		min-width: 0;
	}

	.terminal-state-mark {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		flex: 0 0 auto;
		width: 24px;
		height: 24px;
		border: 1px solid color-mix(in srgb, var(--terminal-tone) 40%, var(--chronicle-border) 60%);
		border-radius: 999px;
		background: color-mix(in srgb, white 90%, var(--terminal-tone) 10%);
		color: color-mix(in srgb, var(--terminal-tone) 78%, var(--chronicle-text) 22%);
		font-size: var(--type-body-sm);
		font-weight: 700;
		line-height: 1;
	}

	.terminal-copy h3 {
		margin: 0;
		font-family: var(--font-display);
		font-size: var(--type-title-md);
		line-height: 1.18;
		letter-spacing: -0.01em;
		font-weight: 650;
		color: var(--chronicle-text);
	}

	.terminal-description {
		margin: 0;
		max-width: 62ch;
		font-size: var(--type-body);
		line-height: 1.55;
		color: var(--chronicle-text-muted);
	}
</style>

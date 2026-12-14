<script lang="ts">
import type { Actor } from "@leitwerk-dev/domain";
import UserInformationDialog from "../components/UserInformationDialog.svelte";
import { logout } from "../lib/api.js";
import { dismissPopoverOnClickOrEscape } from "../lib/keyboard.js";
import { openKeyboardShortcutHelp } from "../lib/keyboard-shortcuts-help.js";
import { followLink } from "../lib/router.svelte";

interface Props {
	open: boolean;
	collapsed: boolean;
	authEnabled: boolean;
	userInformationAvailable?: boolean;
	actor: Actor;
	onLoggedOut: () => void;
	onToggle: () => void;
	onClose: () => void;
}

let {
	open,
	collapsed,
	authEnabled,
	userInformationAvailable = false,
	actor,
	onLoggedOut,
	onToggle,
	onClose,
}: Props = $props();

let userTriggerRef = $state<HTMLButtonElement | null>(null);
let userPopoverRef = $state<HTMLDivElement | null>(null);
let userInformationOpen = $state(false);
let logoutPending = $state(false);
let logoutError = $state<string | null>(null);

const userName = $derived(authEnabled ? (actor.displayName ?? actor.id) : "Anonymous");

$effect(() => {
	if (open && userPopoverRef)
		return dismissPopoverOnClickOrEscape(userPopoverRef, userTriggerRef, (restoreFocus) => {
			onClose();
			if (restoreFocus && userTriggerRef?.isConnected) userTriggerRef.focus();
		});
});

function handleToggleClick() {
	logoutError = null;
	onToggle();
}

function showHelp() {
	onClose();
	openKeyboardShortcutHelp();
}

async function logOut() {
	if (logoutPending) return;
	logoutPending = true;
	logoutError = null;
	try {
		await logout();
		onLoggedOut();
	} catch {
		logoutError = "Couldn't log out. Try again.";
	} finally {
		logoutPending = false;
	}
}
</script>

<div class="sidebar-footer" class:is-collapsed={collapsed}>
	<button
		type="button"
		class="user-trigger"
		class:is-collapsed={collapsed}
		data-action="user-menu"
		data-pressable="true"
		aria-haspopup="dialog"
		aria-controls="user-menu-popover"
		aria-expanded={open}
		aria-label={`User menu for ${userName}`}
		title={userName}
		bind:this={userTriggerRef}
		onclick={handleToggleClick}
	>
		<span class="footer-icon" aria-hidden="true">
			<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
				<circle cx="12" cy="8" r="3.25"></circle>
				<path d="M5.5 19c.7-3.4 3-5.25 6.5-5.25s5.8 1.85 6.5 5.25"></path>
			</svg>
		</span>
		{#if !collapsed}<span class="user-name">{userName}</span>{/if}
	</button>

	{#if open}
		<div
			id="user-menu-popover"
			class="user-popover"
			class:is-collapsed={collapsed}
			data-section="user-menu-popover"
			role="dialog"
			aria-modal="false"
			aria-label={`User options for ${userName}`}
			bind:this={userPopoverRef}
		>
			{#if authEnabled && userInformationAvailable}
				<button type="button" class="user-popover-action" onclick={() => { onClose(); userInformationOpen = true; }}>User information</button>
			{/if}
			<a class="user-popover-action" href="/account/api-tokens" onclick={(event) => { onClose(); followLink(event, "/account/api-tokens"); }}>API tokens</a>
			<button type="button" class="user-popover-action" onclick={showHelp}>Show help</button>
			{#if authEnabled}
				<button
					type="button"
					class="user-popover-action"
					disabled={logoutPending}
					onclick={logOut}
				>
					{logoutPending ? "Logging out…" : "Log out"}
				</button>
				{#if logoutError}<p class="logout-error" role="alert">{logoutError}</p>{/if}
			{/if}
		</div>
	{/if}
</div>

{#if userInformationOpen}
	<UserInformationDialog onClose={() => { userInformationOpen = false; }} />
{/if}

<style>
	.sidebar-footer {
		position: relative;
		flex: 0 0 auto;
		margin-top: 12px;
		padding-top: 12px;
		border-top: 1px solid color-mix(in srgb, var(--chronicle-border) 72%, transparent 28%);
		z-index: 3;
	}

	.sidebar-footer.is-collapsed {
		width: 48px;
		padding-top: 8px;
	}

	.user-trigger {
		display: grid;
		grid-template-columns: 30px minmax(0, 1fr);
		align-items: center;
		gap: 9px;
		width: 100%;
		min-height: 42px;
		padding: 5px 8px;
		border: 1px solid transparent;
		border-radius: var(--radius-sm);
		background: transparent;
		color: var(--chronicle-text-muted);
		font-weight: 620;
		text-align: left;
		cursor: pointer;
	}

	.user-trigger:hover,
	.user-trigger[aria-expanded="true"] {
		border-color: color-mix(in srgb, var(--chronicle-border) 72%, transparent 28%);
		background: color-mix(in srgb, var(--chronicle-card-surface) 78%, transparent 22%);
		color: var(--chronicle-text);
	}

	.user-trigger.is-collapsed {
		display: grid;
		grid-template-columns: 1fr;
		place-items: center;
		width: 48px;
		height: 48px;
		padding: 0;
	}

	.footer-icon,
	.footer-icon svg {
		display: block;
		width: 20px;
		height: 20px;
	}

	.footer-icon {
		justify-self: center;
	}

	.user-name {
		min-width: 0;
		overflow: hidden;
		font-size: 0.875rem;
		line-height: 1.35;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.user-popover {
		position: absolute;
		left: 0;
		bottom: calc(100% + 8px);
		display: grid;
		gap: 4px;
		width: 100%;
		padding: 6px;
		border: 1px solid var(--chronicle-border);
		border-radius: 14px;
		background: var(--chronicle-card-surface);
		box-shadow: var(--chronicle-shadow-soft);
		z-index: 5;
	}

	.user-popover.is-collapsed {
		left: calc(100% + 12px);
		bottom: 0;
		width: 180px;
	}

	.user-popover-action {
		display: block;
		text-decoration: none;
		width: 100%;
		min-height: 38px;
		padding: 8px 10px;
		border: 0;
		border-radius: 10px;
		background: transparent;
		color: var(--chronicle-text);
		font-size: 0.875rem;
		font-weight: 620;
		text-align: left;
		cursor: pointer;
	}

	.user-popover-action:hover:not(:disabled) {
		background: var(--chronicle-panel-muted);
	}

	.user-popover-action:disabled {
		cursor: wait;
		opacity: 0.58;
	}

	.logout-error {
		margin: 4px 8px 6px;
		color: var(--chronicle-danger-text);
		font-size: var(--type-caption);
		line-height: 1.4;
	}
</style>

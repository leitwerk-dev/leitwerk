import escapeHtml from "escape-html";

/** @internal */
export interface LeafOutcomeRendererMeta {
	instanceId: string;
	snapshotId: string;
	leafEntryId: string;
	turnRecordId: string | null;
	createdAt: string;
	schemaVersion: number | null;
	lifecycleStatus?: string | null;
	selectedTurnId?: string | null;
	processUpdatedAt?: string | null;
}

/** @internal */
export interface LeafOutcomeRendererRuntime {
	apiVersion: 1;
	markdown: {
		/** @internal */
		render(markdown: string): string;
	};
	server: {
		/** @internal */
		resolveUrl(path: string): string;
		/** @internal */
		fetch(path: string, init?: RequestInit): Promise<Response>;
	};
	formatRelativeTime(iso: string): string;
}

/** @internal */
export function escapeLeafOutcomeHtml(value: string): string {
	return escapeHtml(value);
}

/** @internal */
export function normalizeLeafOutcomeOptionalText(value: unknown): string | null {
	if (typeof value !== "string") {
		return null;
	}
	const trimmed = value.trim();
	return trimmed === "" ? null : trimmed;
}

/** @internal */
const LeafOutcomeElementBase = (globalThis.HTMLElement ?? class {}) as typeof HTMLElement;

/** @internal */
export abstract class LeafOutcomeCustomElement<TPayload> extends LeafOutcomeElementBase {
	protected readonly shadowRootRef: ShadowRoot;
	private payloadValue: TPayload | null = null;
	private runtimeValue: LeafOutcomeRendererRuntime | null = null;
	private metaValue: LeafOutcomeRendererMeta | null = null;
	private signaledReady = false;

	/** @internal */
	constructor() {
		super();
		this.shadowRootRef = this.attachShadow({ mode: "open" });
	}

	/** @internal */
	set payload(value: TPayload | null) {
		this.payloadValue = value;
		this.renderContent();
	}

	/** @internal */
	get payload(): TPayload | null {
		return this.payloadValue;
	}

	/** @internal */
	set runtime(value: LeafOutcomeRendererRuntime | null) {
		this.runtimeValue = value;
		this.renderContent();
	}

	/** @internal */
	get runtime(): LeafOutcomeRendererRuntime | null {
		return this.runtimeValue;
	}

	/** @internal */
	set meta(value: LeafOutcomeRendererMeta | null) {
		this.metaValue = value;
		this.renderContent();
	}

	/** @internal */
	get meta(): LeafOutcomeRendererMeta | null {
		return this.metaValue;
	}

	connectedCallback(): void {
		this.renderContent();
	}

	protected canRender(): this is this & { runtime: LeafOutcomeRendererRuntime } {
		return this.isConnected && this.runtimeValue !== null;
	}

	protected emitReady(): void {
		if (this.signaledReady) {
			return;
		}
		this.signaledReady = true;
		this.dispatchEvent(
			new CustomEvent("o2-leaf-outcome-ready", {
				bubbles: true,
				composed: true,
			}),
		);
	}

	protected emitError(code: string, message: string): void {
		this.dispatchEvent(
			new CustomEvent("o2-leaf-outcome-error", {
				bubbles: true,
				composed: true,
				detail: { code, message },
			}),
		);
	}

	protected abstract renderContent(): void;
}

import type { ProcessAttentionTarget } from "@leitwerk-dev/protocol";
import { tick } from "svelte";
import type { ChronicleProjection } from "../../chronicle/lib/chronicle-projection.js";
import {
	CHRONICLE_ACTION_SECTION_ANCHOR_ID,
	CHRONICLE_PROCESS_ERROR_SECTION_ANCHOR_ID,
	type ChronicleSelectableItem,
	findChronicleSelectableItem,
	resolveChronicleRailAnchorIdFromActiveAnchor,
	resolveSelectableTurnAnchorId,
} from "../../chronicle/lib/chronicle-selectable-items.js";
import {
	type ChronicleAnchorLayout,
	collectAnchorLayouts,
	isNearChronicleBottom,
	scrollTopForAnchor,
	selectActiveAnchorId,
} from "../../chronicle/lib/scroll-sync.js";
import type { ProcessDetailData } from "../../lib/api.js";
import {
	clearPendingProcessToastFocus,
	type PendingProcessToastFocus,
	pendingProcessToastFocusStore,
} from "../../lib/process-toast-focus.svelte.js";
import {
	CHRONICLE_CLICK_TARGET_TOP_PADDING_PX,
	findOpenActionFormElement,
	getChronicleViewportMetrics,
	isAtChronicleBottom,
	readScrollableElementLayout,
	resolveScrollTargetLayout,
} from "./process-detail-chronicle-dom.js";

interface ProcessDetailChronicleScrollArgs {
	readonly suspended?: boolean;
	get instanceId(): string;
	get detail(): ProcessDetailData | null;
	get projection(): ChronicleProjection;
	get railItems(): readonly ChronicleSelectableItem[];
	get viewport(): HTMLDivElement | null;
	get openActionFormId(): string | null;
	onCloseBlockingDetailOverlays: () => void;
}

function createTimeoutScheduler(callback: () => void, delayMs = 0) {
	let timerId: ReturnType<typeof setTimeout> | null = null;
	return {
		schedule(options: { force?: boolean } = {}) {
			if (options.force && timerId !== null) {
				clearTimeout(timerId);
				timerId = null;
			}
			if (timerId !== null) {
				return;
			}
			timerId = setTimeout(() => {
				timerId = null;
				callback();
			}, delayMs);
		},
		cancel() {
			if (timerId === null) {
				return;
			}
			clearTimeout(timerId);
			timerId = null;
		},
	};
}

function createFrameScheduler<T>(callback: (value: T) => void) {
	let frameId: number | null = null;
	let frameValue: T | null = null;
	function cancel() {
		if (frameId === null) {
			return;
		}
		cancelAnimationFrame(frameId);
		frameId = null;
		frameValue = null;
	}
	return {
		schedule(value: T, options: { force?: boolean } = {}) {
			if (options.force || (frameId !== null && frameValue !== value)) {
				cancel();
			}
			if (frameId !== null) {
				return;
			}
			frameValue = value;
			frameId = requestAnimationFrame(() => {
				const scheduledValue = frameValue;
				frameId = null;
				frameValue = null;
				if (scheduledValue !== null) {
					callback(scheduledValue);
				}
			});
		},
		cancel,
	};
}

function setViewportScrollTop(
	viewport: HTMLDivElement,
	top: number,
	behavior: ScrollBehavior = "auto",
) {
	if (typeof viewport.scrollTo === "function") {
		viewport.scrollTo({ top, behavior });
		return;
	}
	viewport.scrollTop = top;
}

function observeChronicleLayoutInvalidation(
	viewport: HTMLDivElement,
	onInvalidate: () => void,
): () => void {
	const cleanups: Array<() => void> = [];
	// Observe the rows and containers that position anchors, including banners
	// and retry disclosures. A streamed text update inside a row only matters
	// if it changes the row's size.
	const layoutElements = new Set<Element>([viewport, ...viewport.children]);
	for (const anchor of viewport.querySelectorAll<HTMLElement>("[data-anchor-id]")) {
		let element: HTMLElement | null = anchor;
		while (element && !layoutElements.has(element)) {
			layoutElements.add(element);
			element = element.parentElement;
		}
	}

	if (typeof ResizeObserver !== "undefined") {
		const observer = new ResizeObserver(onInvalidate);
		if (viewport.parentElement instanceof HTMLElement) {
			observer.observe(viewport.parentElement);
		}
		for (const element of layoutElements) {
			observer.observe(element);
		}
		cleanups.push(() => observer.disconnect());
	}

	if (typeof MutationObserver !== "undefined") {
		const observer = new MutationObserver(onInvalidate);
		for (const element of layoutElements) {
			observer.observe(element, {
				childList: true,
				attributeFilter: ["hidden", "open", "data-anchor-id"],
			});
		}
		cleanups.push(() => observer.disconnect());
	}

	return () => {
		for (const cleanup of cleanups) {
			cleanup();
		}
	};
}

export function createProcessDetailChronicleScroll(args: ProcessDetailChronicleScrollArgs) {
	// Scrolling and text-only summaries leave anchor offsets unchanged. The
	// layout observer invalidates them on resize, disclosure and history edits.
	let anchorLayouts: ChronicleAnchorLayout[] | null = null;
	let activeAnchorId = $state<string | null>(null);
	let activeAnchorOverrideId = $state<string | null>(null);
	let observedViewportLayout: {
		viewport: HTMLDivElement;
		width: number;
		height: number;
		scrollTop: number;
	} | null = null;
	let reflowScrollTop: number | null = null;
	let isNearBottom = $state(true);
	let questionVisible = $state(false);
	const hasOpenQuestion = $derived(
		args.detail?.questionRequests?.some((request) => request.status === "open"),
	);
	let isViewportAboveOpenActionForm = $state(false);
	let observedProcessId = $state<string | null>(null);
	let hasObservedManualChronicleScroll = $state(false);
	let isProgrammaticChronicleScroll = $state(false);
	let programmaticChronicleScrollTargetTop = $state<number | null>(null);
	let shouldFollowLiveTail = $state(false);
	let isLayoutObserverReady = $state(false);
	let initialBottomPinStableFrameCount = $state(0);
	let initialBottomPinLastScrollHeight = $state<number | null>(null);
	let isInitializingToBottom = $state(false);
	let previousHadLiveTail = $state(false);
	let pendingToastFocus = $state<PendingProcessToastFocus | null>(null);

	const activeAnchorSyncScheduler = createTimeoutScheduler(syncActiveAnchorFromViewportNow);
	const chronicleLayoutScheduler = createFrameScheduler(runChronicleLayoutPass);
	const initialBottomPinScheduler = createFrameScheduler(() => continueInitialBottomPin());

	$effect(() => {
		if (!args.suspended) return;
		shouldFollowLiveTail = false;
		hasObservedManualChronicleScroll = true;
		stopInitialBottomPin();
		activeAnchorSyncScheduler.cancel();
		chronicleLayoutScheduler.cancel();
	});

	const showJumpToLatest = $derived.by(() => {
		if (!args.detail || args.projection.timelineItems.length === 0) {
			return false;
		}
		if (hasOpenQuestion && questionVisible) return false;
		if (args.openActionFormId && !isViewportAboveOpenActionForm) {
			return false;
		}
		if (args.projection.liveTail) {
			return !shouldFollowLiveTail || !isNearBottom;
		}
		return !isNearBottom;
	});

	const _anchorLayoutSignature = $derived.by(() => {
		const timelineAnchorIds = new Set<string>();
		const timelineSignatureParts = args.projection.timelineItems.map((item) => {
			if ("anchorId" in item) {
				timelineAnchorIds.add(item.anchorId);
				return item.anchorId;
			}
			return `${item.kind}`;
		});
		const nonTimelineRailAnchors = args.railItems
			.map((item) => item.anchorId)
			.filter((anchorId) => !timelineAnchorIds.has(anchorId));
		return [...timelineSignatureParts, ...nonTimelineRailAnchors].join("|");
	});

	$effect(() => {
		const processId = args.detail?.process.id ?? null;
		args.railItems;
		if (!processId) {
			observedProcessId = null;
			activeAnchorId = null;
			activeAnchorOverrideId = null;
			stopInitialBottomPin();
			return;
		}
		if (observedProcessId !== processId) {
			observedProcessId = processId;
			observedViewportLayout = null;
			reflowScrollTop = null;
			activeAnchorId = null;
			activeAnchorOverrideId = null;
			hasObservedManualChronicleScroll = false;
			shouldFollowLiveTail = args.projection.liveTail !== null;
			startInitialBottomPin();
		}
		queueMicrotask(() => {
			if (args.detail?.process.id !== processId) {
				return;
			}
			if (isInitializingToBottom) {
				scheduleInitialBottomPin({ force: true });
				return;
			}
			scheduleActiveAnchorSync({ force: true });
		});
	});

	$effect(() => {
		args.railItems;
		if (
			activeAnchorOverrideId &&
			!findChronicleSelectableItem(args.railItems, activeAnchorOverrideId)
		) {
			activeAnchorOverrideId = null;
		}
	});

	$effect(() => {
		const liveTail = args.projection.liveTail;
		if (!args.viewport || !liveTail || !shouldFollowLiveTail) {
			return;
		}
		const metrics = getChronicleViewportMetrics(args.viewport);
		if (metrics && hasObservedManualChronicleScroll && !isNearChronicleBottom(metrics)) {
			shouldFollowLiveTail = false;
			return;
		}
		queueMicrotask(() => {
			if (!args.viewport || !shouldFollowLiveTail) {
				return;
			}
			pinChronicleToBottomNow();
		});
	});

	$effect(() => {
		const hasLiveTail = args.projection.liveTail !== null;
		const wasFollowingLiveTail = shouldFollowLiveTail;

		if (previousHadLiveTail && !hasLiveTail && wasFollowingLiveTail) {
			shouldFollowLiveTail = false;
			queueMicrotask(() => {
				if (!args.viewport) {
					return;
				}
				pinChronicleToBottomNow();
			});
		}

		if (previousHadLiveTail && !hasLiveTail && shouldFollowLiveTail) {
			shouldFollowLiveTail = false;
		}

		previousHadLiveTail = hasLiveTail;
	});

	$effect(() => {
		const viewport = args.suspended ? null : args.viewport;
		_anchorLayoutSignature;
		if (!viewport) {
			return;
		}

		void tick().then(() => {
			if (args.viewport !== viewport) {
				return;
			}
			scheduleChronicleLayoutPass(viewport);
		});
	});

	$effect(() => {
		const viewport = args.suspended ? null : args.viewport;
		_anchorLayoutSignature;
		anchorLayouts = null;
		if (!viewport) {
			isLayoutObserverReady = false;
			return;
		}

		isLayoutObserverReady = false;
		const cleanup = observeChronicleLayoutInvalidation(viewport, () => {
			anchorLayouts = null;
			scheduleChronicleLayoutPass(viewport);
		});
		isLayoutObserverReady = true;
		return () => {
			isLayoutObserverReady = false;
			cleanup();
		};
	});

	$effect(() => {
		return pendingProcessToastFocusStore.subscribe((focusRequest) => {
			pendingToastFocus = focusRequest;
		});
	});

	$effect(() => {
		const focusRequest = pendingToastFocus;
		if (
			!focusRequest ||
			focusRequest.instanceId !== args.instanceId ||
			!args.detail ||
			!args.viewport
		) {
			return;
		}
		const { target } = focusRequest;
		if (target.kind === "question_request") {
			const request = args.detail.questionRequests?.find(({ id }) => id === target.requestId);
			if (!request) return;
			if (request.status !== "open") {
				clearPendingProcessToastFocus();
				return;
			}
			args.onCloseBlockingDetailOverlays();
			void tick().then(() => {
				document
					.getElementById(`question-request-${request.id}`)
					?.querySelector<HTMLElement>('[data-unanswered="true"] :is(input, textarea):enabled')
					?.focus({ preventScroll: true });
				jumpToLatest();
				clearPendingProcessToastFocus();
			});
			return;
		}
		const targetAnchorId = resolveToastFocusAnchorId(target);
		if (!targetAnchorId) return;
		args.onCloseBlockingDetailOverlays();
		void tick().then(() => {
			jumpToAnchor(targetAnchorId);
			clearPendingProcessToastFocus();
		});
	});

	$effect(() => {
		const actionId = args.openActionFormId;
		if (!actionId) {
			isViewportAboveOpenActionForm = false;
			return;
		}
		void tick().then(() => {
			if (args.openActionFormId !== actionId) {
				return;
			}
			updateOpenActionFormViewportPosition();
			scheduleActiveAnchorSync({ force: true });
		});
	});

	$effect(() => {
		return () => {
			activeAnchorSyncScheduler.cancel();
			chronicleLayoutScheduler.cancel();
			stopInitialBottomPin();
		};
	});

	function runChronicleLayoutPass(viewport: HTMLDivElement) {
		if (args.suspended) return;
		if (args.viewport !== viewport) {
			return;
		}
		if (isInitializingToBottom || shouldAutoPinChronicle()) {
			pinChronicleToBottomNow();
			if (isInitializingToBottom) {
				scheduleInitialBottomPin({ force: true });
			}
			return;
		}
		syncActiveAnchorFromViewportNow();
	}

	function scheduleChronicleLayoutPass(
		viewport: HTMLDivElement,
		options: { force?: boolean } = {},
	) {
		chronicleLayoutScheduler.schedule(viewport, options);
	}

	function stopInitialBottomPin() {
		isInitializingToBottom = false;
		initialBottomPinStableFrameCount = 0;
		initialBottomPinLastScrollHeight = null;
		initialBottomPinScheduler.cancel();
	}

	function startInitialBottomPin() {
		isInitializingToBottom = true;
		initialBottomPinStableFrameCount = 0;
		initialBottomPinLastScrollHeight = null;
		scheduleInitialBottomPin({ force: true });
	}

	function scheduleInitialBottomPin(options: { force?: boolean } = {}) {
		if (args.suspended) return;
		if (!isInitializingToBottom) {
			return;
		}
		initialBottomPinScheduler.schedule(undefined, options);
	}

	function continueInitialBottomPin() {
		if (args.suspended) return;
		if (!isInitializingToBottom) {
			return;
		}
		if (!args.viewport) {
			scheduleInitialBottomPin();
			return;
		}
		pinChronicleToBottomNow();
		const metrics = getChronicleViewportMetrics(args.viewport);
		if (!metrics) {
			scheduleInitialBottomPin();
			return;
		}
		const stableHeight = initialBottomPinLastScrollHeight === metrics.scrollHeight;
		const atTarget = Math.abs(metrics.scrollTop - latestScrollTop(args.viewport)) <= 1;
		initialBottomPinStableFrameCount =
			stableHeight && atTarget ? initialBottomPinStableFrameCount + 1 : 0;
		initialBottomPinLastScrollHeight = metrics.scrollHeight;
		if (hasObservedManualChronicleScroll || initialBottomPinStableFrameCount >= 2) {
			stopInitialBottomPin();
			return;
		}
		scheduleInitialBottomPin();
	}

	function shouldAutoPinChronicle() {
		const metrics = getChronicleViewportMetrics(args.viewport);
		if (isInitializingToBottom) {
			return true;
		}
		if (hasOpenQuestion && hasObservedManualChronicleScroll) return false;
		if (args.projection.liveTail && (shouldFollowLiveTail || isNearBottom)) {
			return true;
		}
		if (!metrics) {
			return !hasObservedManualChronicleScroll;
		}
		if (hasObservedManualChronicleScroll && !isNearChronicleBottom(metrics)) {
			return false;
		}
		return !hasObservedManualChronicleScroll;
	}

	function resolveToastFocusAnchorId(target: ProcessAttentionTarget): string | null {
		const actionSectionAnchorId = findChronicleSelectableItem(
			args.railItems,
			CHRONICLE_ACTION_SECTION_ANCHOR_ID,
		)
			? CHRONICLE_ACTION_SECTION_ANCHOR_ID
			: null;
		const processErrorSectionAnchorId = findChronicleSelectableItem(
			args.railItems,
			CHRONICLE_PROCESS_ERROR_SECTION_ANCHOR_ID,
		)
			? CHRONICLE_PROCESS_ERROR_SECTION_ANCHOR_ID
			: null;
		if (target.kind === "action_required") {
			return actionSectionAnchorId;
		}
		const failedTurnRecordId = args.detail?.recovery?.turnRecordId ?? null;
		const failedTurnAnchorId = failedTurnRecordId
			? resolveSelectableTurnAnchorId(args.projection, failedTurnRecordId)
			: null;
		if (target.kind === "turn_failed") {
			return failedTurnAnchorId ?? actionSectionAnchorId ?? processErrorSectionAnchorId;
		}
		return (
			processErrorSectionAnchorId ??
			failedTurnAnchorId ??
			actionSectionAnchorId ??
			args.railItems.at(-1)?.anchorId ??
			null
		);
	}

	function resolveActiveAnchorIdFromViewport(
		nextAnchorLayouts: readonly ChronicleAnchorLayout[],
		viewportMetrics: { scrollTop: number; clientHeight: number; scrollHeight: number },
	): string | null {
		if (viewportMetrics.scrollTop <= 5 && args.projection.promptItem) {
			return args.projection.promptItem.anchorId;
		}
		const atBottom = isAtChronicleBottom(viewportMetrics, 40);
		if (viewportMetrics.scrollTop <= 5 && !atBottom) {
			return resolveChronicleRailAnchorIdFromActiveAnchor(
				args.projection,
				args.railItems,
				nextAnchorLayouts[0]?.anchorId ?? null,
			);
		}
		const pendingRailItem = args.railItems.find(
			(item) => item.anchorId === CHRONICLE_ACTION_SECTION_ANCHOR_ID,
		);
		if (atBottom && pendingRailItem && !args.projection.liveTail) {
			return CHRONICLE_ACTION_SECTION_ANCHOR_ID;
		}
		if (atBottom && !args.projection.liveTail) {
			return args.railItems.at(-1)?.anchorId ?? args.projection.promptItem?.anchorId ?? null;
		}
		const viewportAnchorId = selectActiveAnchorId(nextAnchorLayouts, viewportMetrics);
		return resolveChronicleRailAnchorIdFromActiveAnchor(
			args.projection,
			args.railItems,
			viewportAnchorId,
		);
	}

	function observeViewportLayout(viewport: HTMLDivElement) {
		const previous = observedViewportLayout;
		// Hiding the return button after a reflow grows the viewport. The browser
		// can clamp scrollTop to the new end in a separate scroll event.
		const clampedAfterGrowth =
			previous &&
			previous.height < viewport.clientHeight &&
			previous.scrollTop > viewport.scrollTop &&
			viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 1;
		if (
			previous?.viewport === viewport &&
			(previous.width !== viewport.clientWidth || clampedAfterGrowth) &&
			!isInitializingToBottom &&
			!shouldFollowLiveTail
		) {
			// A manual scroll to the end can hide the return button before the
			// next anchor sync. Preserve an existing selection on that height
			// change, but never restore the item the reader just scrolled past.
			if (previous.width !== viewport.clientWidth) activeAnchorOverrideId ??= activeAnchorId;
			// Ignore only the scroll caused by reflow, not the next manual scroll after a resize.
			reflowScrollTop = previous.scrollTop !== viewport.scrollTop ? viewport.scrollTop : null;
		} else if (previous?.viewport !== viewport) {
			reflowScrollTop = null;
		}
		observedViewportLayout = {
			viewport,
			width: viewport.clientWidth,
			height: viewport.clientHeight,
			scrollTop: viewport.scrollTop,
		};
	}

	function syncActiveAnchorFromViewportNow() {
		if (args.suspended) return;
		const viewport = args.viewport;
		if (!viewport) {
			activeAnchorId = null;
			return;
		}
		observeViewportLayout(viewport);
		const viewportMetrics = {
			scrollTop: viewport.scrollTop,
			clientHeight: viewport.clientHeight,
			scrollHeight: viewport.scrollHeight,
		};
		if (!anchorLayouts || typeof ResizeObserver === "undefined")
			anchorLayouts = collectAnchorLayouts(viewport);
		const question = firstUnansweredQuestion(viewport);
		questionVisible = Boolean(
			question &&
				question.top >= viewport.scrollTop - 1 &&
				question.top + question.height <= viewport.scrollTop + viewport.clientHeight + 1,
		);
		isNearBottom = isNearChronicleBottom(viewportMetrics);
		updateOpenActionFormViewportPosition(viewportMetrics);
		const viewportActiveAnchorId = resolveActiveAnchorIdFromViewport(
			anchorLayouts,
			viewportMetrics,
		);
		activeAnchorId =
			(activeAnchorOverrideId && findChronicleSelectableItem(args.railItems, activeAnchorOverrideId)
				? activeAnchorOverrideId
				: null) ?? viewportActiveAnchorId;
		if (args.projection.liveTail && shouldFollowLiveTail && !isNearBottom) {
			shouldFollowLiveTail = false;
		}
	}

	function scheduleActiveAnchorSync(options: { force?: boolean } = {}) {
		activeAnchorSyncScheduler.schedule(options);
	}

	function markProgrammaticChronicleScroll(targetTop: number | null = null) {
		isProgrammaticChronicleScroll = true;
		programmaticChronicleScrollTargetTop = targetTop;
	}

	function pinChronicleToBottomNow() {
		if (args.suspended) return;
		if (!args.viewport) {
			return;
		}
		scrollToLatest();
		isNearBottom = true;
		syncActiveAnchorFromViewportNow();
	}

	function firstUnansweredQuestion(viewport: HTMLElement) {
		if (!hasOpenQuestion) return null;
		// A toast can focus a later request. Keep its question in view during layout changes.
		const legend =
			viewport.querySelector<HTMLElement>('[data-unanswered="true"]:focus-within legend') ??
			viewport.querySelector<HTMLElement>('[data-unanswered="true"] legend');
		return legend && readScrollableElementLayout(viewport, legend);
	}

	// A tall form can put its submit button a whole screen below its question.
	// Keep the end of the Chronicle in view whenever both fit.
	function latestScrollTop(viewport: HTMLElement) {
		const bottom = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
		const question = firstUnansweredQuestion(viewport);
		return question ? Math.min(bottom, Math.max(0, question.top - 8)) : bottom;
	}

	function scrollToLatest(behavior: ScrollBehavior = "auto") {
		const viewport = args.viewport;
		if (!viewport) {
			return false;
		}
		const targetTop = latestScrollTop(viewport);
		const shouldScroll = Math.abs(viewport.scrollTop - targetTop) > 1;
		if (shouldScroll) {
			markProgrammaticChronicleScroll(targetTop);
		}
		setViewportScrollTop(viewport, targetTop, behavior);
		return shouldScroll;
	}

	function jumpToLatest() {
		if (!args.viewport) {
			return;
		}
		activeAnchorOverrideId = null;
		shouldFollowLiveTail = args.projection.liveTail !== null;
		hasObservedManualChronicleScroll = false;
		startInitialBottomPin();
		scrollToLatest();
		isNearBottom = true;
		syncActiveAnchorFromViewportNow();
		scheduleActiveAnchorSync({ force: true });
	}

	function updateOpenActionFormViewportPosition(
		viewportMetrics: {
			scrollTop: number;
			clientHeight: number;
			scrollHeight: number;
		} | null = getChronicleViewportMetrics(args.viewport),
	) {
		const viewport = args.viewport;
		if (!args.openActionFormId || !viewportMetrics || !viewport) {
			isViewportAboveOpenActionForm = false;
			return;
		}
		const formElement = findOpenActionFormElement(viewport, args.openActionFormId);
		const formLayout = formElement ? readScrollableElementLayout(viewport, formElement) : null;
		if (!formLayout) {
			isViewportAboveOpenActionForm = false;
			return;
		}
		isViewportAboveOpenActionForm =
			viewportMetrics.scrollTop + viewportMetrics.clientHeight < formLayout.top - 1;
	}

	function scrollToAnchor(anchorId: string, behavior: ScrollBehavior = "auto") {
		const anchor = document.getElementById(anchorId);
		const collapsedBody =
			anchor?.closest(".turn-body[hidden]") ?? anchor?.querySelector(".turn-body[hidden]");
		const failureToggle = collapsedBody?.parentElement?.querySelector<HTMLButtonElement>(
			'[data-action="toggle-failed-turn"][aria-expanded="false"]',
		);
		if (failureToggle) {
			failureToggle.click();
			void tick().then(() => scrollToAnchor(anchorId, behavior));
			return;
		}
		const viewport = args.viewport;
		if (!viewport) {
			return false;
		}
		const targetLayout = resolveScrollTargetLayout(viewport, anchorId);
		if (targetLayout) {
			const top = scrollTopForAnchor(targetLayout, viewport.clientHeight, {
				align: targetLayout.align,
				startPaddingPx:
					targetLayout.align === "start" ? CHRONICLE_CLICK_TARGET_TOP_PADDING_PX : undefined,
				scrollHeight: viewport.scrollHeight,
			});
			const shouldScroll = Math.abs(viewport.scrollTop - top) > 1;
			if (shouldScroll) {
				markProgrammaticChronicleScroll(top);
			}
			setViewportScrollTop(viewport, top, behavior);
			return shouldScroll;
		}
		if (!anchor) {
			return false;
		}
		markProgrammaticChronicleScroll();
		anchor.scrollIntoView?.({ behavior, block: "end" });
		return true;
	}

	function jumpToAnchor(anchorId: string) {
		const activeItem = findChronicleSelectableItem(args.railItems, anchorId);
		if (!activeItem) {
			return;
		}
		hasObservedManualChronicleScroll = true;
		stopInitialBottomPin();
		shouldFollowLiveTail = args.projection.liveTail?.anchorId === activeItem.anchorId;
		const targetAnchorId = activeItem.anchorId;
		activeAnchorOverrideId = targetAnchorId;
		activeAnchorId = targetAnchorId;
		// Reveal historical attempts before measuring their scroll position.
		let ancestor = document.getElementById(targetAnchorId)?.parentElement;
		while (ancestor) {
			if (ancestor instanceof HTMLDetailsElement) ancestor.open = true;
			ancestor = ancestor.parentElement;
		}
		if (shouldFollowLiveTail && hasOpenQuestion) scrollToLatest();
		else scrollToAnchor(targetAnchorId, "auto");
		syncActiveAnchorFromViewportNow();
		scheduleActiveAnchorSync({ force: true });
	}

	function handleScroll() {
		if (args.suspended) return;
		if (args.viewport) observeViewportLayout(args.viewport);
		const viewportMetrics = getChronicleViewportMetrics(args.viewport);
		const isProgrammaticScrollAtTarget =
			isProgrammaticChronicleScroll &&
			viewportMetrics !== null &&
			(programmaticChronicleScrollTargetTop === null ||
				Math.abs(viewportMetrics.scrollTop - programmaticChronicleScrollTargetTop) <= 1);
		const isReflowScroll =
			reflowScrollTop !== null && viewportMetrics?.scrollTop === reflowScrollTop;
		reflowScrollTop = null;
		if (!isProgrammaticScrollAtTarget && !isReflowScroll) {
			// Scroll events can arrive after a zero-delay timer in Firefox. Keep the
			// selected rail item until the viewport actually leaves our target.
			isProgrammaticChronicleScroll = false;
			programmaticChronicleScrollTargetTop = null;
			activeAnchorOverrideId = null;
			hasObservedManualChronicleScroll = true;
			stopInitialBottomPin();
		}
		if (isProgrammaticScrollAtTarget && programmaticChronicleScrollTargetTop === null) {
			isProgrammaticChronicleScroll = false;
		}
		if (viewportMetrics) {
			isNearBottom = isNearChronicleBottom(viewportMetrics);
			updateOpenActionFormViewportPosition(viewportMetrics);
			if (args.projection.liveTail) {
				shouldFollowLiveTail = isAtChronicleBottom(viewportMetrics);
			}
		} else {
			isViewportAboveOpenActionForm = false;
		}
		scheduleActiveAnchorSync();
	}

	return {
		get activeAnchorId() {
			return activeAnchorId;
		},
		get showJumpToLatest() {
			return showJumpToLatest;
		},
		get isLayoutObserverReady() {
			return isLayoutObserverReady;
		},
		handleScroll,
		jumpToAnchor,
		jumpToLatest,
	};
}

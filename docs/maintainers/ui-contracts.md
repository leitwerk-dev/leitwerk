# UI contracts

The Svelte 5 SPA (`packages/ui`) renders server-owned state from HTTP snapshots and updates incrementally from [WebSocket frames](websocket.md). This page defines architectural UI contracts for maintainers; for user workflows, see [Operate a process](../users/operate-processes.md) and [Settings](../users/settings.md).

## Routes and shell

| Route | View |
| --- | --- |
| `/` | Dashboard with a five-row **Needs attention** preview from `GET /api/processes/browse`. The separate `GET /api/dashboard` snapshot covers definitions, watchers, skills, retained process counts, estimated costs and cached model configuration issues. |
| `/processes/new` | Process gallery and `GenericLauncher` (`/config`, `/system`, and `/?launcher=…` forward here). |
| `/processes` | Searchable, filterable, sortable table of current, scheduled, and terminal records. |
| `/processes/:instanceId` | Process detail (Turn Rail, Chronicle, and optional `?inspect=…` Process Inspector). |
| `/future-launches/:futureExecutionId` | Scheduled launch inspection, editing, and cancellation. |
| `/wiki`, `/wiki/:topicId/:pageId` | Solution wikis (`WikiPage.svelte`). |
| `/settings` | Scoped settings (`?scope=…`, URL-persisted collection filters and editor state). |
| `/skills`, `/skills/installed/:id`, `/skills/available/:repo/:id` | Installed, Bundled, and Remote skill catalog. |
| `/watchers` | Read-only configured watcher registrations. |
| `/account/api-tokens` | Personal (or shared anonymous) API token management. |

The dashboard refreshes both snapshots on entry, reconnect, tab return, manual refresh and every 30 seconds while visible. A failed refresh retains the last successful snapshot for that section. Dashboard lifecycle counts combine active and discovered instances as Running and exclude future and deleted records. Missing cost telemetry yields partial or unavailable estimates.

The attention preview and **All processes** use the same server query. Explicit `?status=all`, `?status=needs_attention` and `?status=waiting_on_others` links override the saved type and status, keeping the sort. Live process and schedule changes refresh both views. Question and tool approval events refresh them even without a lifecycle change.

An **Action required** notification clears when the server reports a different selected turn, a transition out of waiting, or a scheduled action for the same process. When an operator answers a question, the server includes `questionRequestId` in the `question_answered` process event. Each tab dismisses the notice for that process and request. Other notifications keep their original expiry.

The server filters and orders process and scheduled launch keys together, then loads the selected page. The sidebar and **All processes** refresh the full range already loaded for the current query. A superseded response cannot replace that range.

The server projects attention before filtering and pagination. Each browse row carries the timestamp used for **Timeline**. For **Needs attention**, a process appears once with its newest open question or approval. Questions take precedence when request times match. Blocked actions and starts use the time the block was detected. Other rows use the last process update. The dashboard shows the five newest rows in that order. Browsing uses the same binary text order in SQLite and across pages, including title and ID tie breakers. A running process with a current open question or tool approval belongs to both **Running** and **Needs attention**. Requests must match the selected turn and its accepted, running record. Questions also require the current worker lease. Waiting steps with visible human choices count as decisions unless marked passive. Other waits appear under **Waiting on others**. A scheduled action replaces the decision on its existing row. Blocked schedules and errors need attention. These groups leave the lifecycle and process tree intact.

The **Processes** sidebar groups nonterminal and scheduled work by definition ID. Its counts cover the full dataset: blocked schedules share **Err** with process errors, and delayed actions replace their owner in both counts and results. **All processes** keeps its own browse semantics. Instance pages load only for the open type, apply search and status before pagination, and refresh the open query on live updates or reconnect. Current runs and delayed actions link to process detail; scheduled starts and cron jobs link to scheduled-launch detail.

The shell controls when the sidebar can collapse. Escape dismisses the active sidebar popover and returns focus to its trigger. An open modal takes precedence.

A live refresh queued during pagination survives a failed page load. After a successful retry, the sidebar refreshes all loaded rows for the open query.

The rail opens the same type table before drilling into instances. Escape closes the popover before the mobile navigation drawer; it returns focus to the opener. Back in the rail returns focus to the prior type.

When OIDC claims are retained, the account menu exposes **User information** (`GET /api/auth/user-information`, last-login snapshot; omitted for GitHub and anonymous mode).

## Launcher readiness and admission

- The shell keeps edited launch values in a per-launcher map in memory. An accepted launch, explicit discard or shell teardown clears the corresponding draft. Relaunch and schedule editing bypass that map. Hidden step overrides stay in the draft and are omitted from validation and submission.
- Process gallery cards stay openable when blocked or partially ready so operators can inspect remediation.
- `GenericLauncher` waits for dependent choices to settle before requesting readiness and a single `draft` response with validation errors and model choices. Text and number fields wait 300 ms after typing. Blur and select changes request an immediate check. Background validation preserves focus. The server validates again on submission.
- Launch acceptance records recent values from the submitted input, including when a checklist completes after a later edit. Only the submitted draft revision can be cleared. A late submission error appears only on a matching draft.
- Scheduled launches and actions keep local date, hour, and minute together. Switching modes preserves partial edits. Creating, canceling, or replacing a schedule discards the previous draft, including changes made in another tab. Editing other fields preserves the exact saved instant, even during a repeated hour. Convert a complete local time to UTC only if it maps back to the same date and time, including on daylight-saving transition days. Only the current cron expression can update its preview.
- The compact composer and expanded form share the current decision. A new selected turn, plan revision or execution clears prior drafts even if the action ID is reused. A refresh that replaces the edited schedule closes the editor. Reopening reads its saved values. If an action loses scheduling permission, the Chronicle keeps the saved label and **Cancel** available and closes the editor. A response can release only its own busy indicator.
- When an immediate action has a model override, wait for the matching preview before sending it. Ctrl+Enter or Command+Enter checks the focused text too. Canceling the form, switching actions or editing any field, model or schedule while that check runs cancels the submission. Saving a scheduled action preserves its model override while the preview is pending or unavailable. A preview that rules out an LLM turn clears the override on save.
- Immediate launches create a `LaunchRun` checklist and navigate once `instanceId` exists; process detail projects startup across four phases (`Request worker`, `Start worker`, `Prepare runtime`, `Start first turn`) from correlated `TurnStartRecord`, `WorkerLease`, readiness, and accepted-turn records—never from `LaunchRun` alone—keeping elapsed timers silent to screen readers. Scheduled launches (`once` / `cron`) save without creating a `LaunchRun`.

Model selects use native option groups (Free, Economy, Standard, Premium, Other models) with stable profile-ID ordering. Turn controls use the server's turn-specific catalog. A missing or excluded saved selection is not silently reset to Automatic. Launcher previews explain skipped preferences and show readiness errors before admission, including errors on optional branches. Availability stays separate from eligibility; an unavailable winner is not substituted. Show **Why unavailable?** only when the chosen profile is missing, excluded, or unavailable, or automatic selection has no usable candidate.

## Chronicle and Turn Rail

Process detail preserves three regions on desktop (Turn Rail + Chronicle inside the process workspace; sidebar globally) and adapts Turn Rail into a quick-navigation sheet on narrow viewports. The Chronicle and Turn Rail remain mounted while hidden/inert during inspection so form drafts and disclosures survive.

- **Load earlier steps** reads up to 40 turns at a time from `GET /api/processes/:instanceId/history?beforeTurnRecordId=…`. The initial `ui-snapshot` supplies the latest 40 turns and owns selection, active work, recovery and startup through the first accepted start. It still accepts the cursor for older clients.
- **History pages** include their own previews, projected annotations, inputs and event watermark. An input or unlinked outcome at the page boundary belongs to the newer page. A mapped attempt uses the frozen item label for its recorded position. Merge by stable ID, preserve the current watermark and discard older pages when the process, plan revision or session signature changes. **Show in chronicle** loads preceding pages until the inspected execution is visible. Full primary-path annotations and raw source events stay in dedicated reads.
- **Earlier attempts** groups only adjacent retries of a failed turn linked by `parentTurnRecordId` for the same mapped item, if any. An intervening note or result separates the attempts in both Chronicle and Turn Rail. Consecutive completed cycles may fold into **Earlier updates**. Failed, running and waiting turns stay visible.
- **Scheduled actions and external waits** appear in the Chronicle and Turn Rail even before the first turn. Attach an external wait to the latest execution only when the turn IDs match. Otherwise, give the wait a separate entry.
- **Lazy execution evidence:** Initial snapshots carry compact summaries, never `TurnTraceSnapshot`. Live turns with only tool or retry activity open the full Trace through Turn details. Show reasoning targets a thinking entry when a preview is available. Inline reasoning previews reserve a fixed 4-line height without a nested scrollbar or animation. Full Trace, Context, and Configuration load only when requested in the Inspector—never prefetched on load, hover, idle, or while the Inspector is closed.
- **Recovery and questions:** Recovery controls (`Retry`, `Continue`, startup recovery) stay on the failed turn or standalone error section without changing `selectedTurnId`. Open `ask_questions` forms and ticket approvals (`Review issue`) resolve inline in the Chronicle; Inspector views show read-only summaries linking back to the Chronicle.
- **Scoped summaries:** Process summary dismissal is browser-local preference (`localStorage`), restorable from Inspector **Overview**.

## Process Inspector

**Inspect process** (`?inspect=process|step|execution`) replaces the process workspace with a breadcrumb-navigated inspector backed by browser history (`Escape` and **Return to process** restore scroll position and focus).

- **Process scope:** **Overview** (status, usage coverage, repositories, deliverables), **Workflow**, **Inputs & configuration** (original prompt, parameters, inline `Edit models` for nonterminal processes, scoped `ProcessSettings`), and **Context map** (Map and List views of execution inheritance and supplied products).
- **Step scope:** Current workflow definition contracts, declared tools, model policy, transitions, and links to matching Chronicle executions.
- **Execution scope:** **Trace** (opts into scrolling via **Follow live**; scrolling up disables it), **Context** (**Open exact source boundary**, ancestry, supplied products), and **Configuration** (per-call retained system prompt, appended instructions, context files, tools, and explicit `not_recorded` / `redacted` evidence states).

When the initial tree is partial, opening **Context map** reads `GET /api/processes/:instanceId/context-map`. The map and list share the process-wide conversation and product links, including links to executions outside the loaded Chronicle. **Fit map** shows the entire graph even when it needs a scale below the manual zoom limit. **Show selected** restores 100% and scrolls to the execution. A refresh for the same process keeps the current map position and zoom. Switching processes clears the previous map.

**Trace** matches tool calls and results separately by execution and tool call ID. A retained answer can coexist with a recorded tool result missing from the session. Retained redaction and truncation take precedence. Stream deltas link to a retained assistant entry only through its worker lease and Pi turn. For older entries without a reliable link, redacted reasoning suppresses ambiguous deltas in that execution. A retained tool result suppresses raw output for its tool call ID even when the entry has no recorded owner.

The **Workflow** tab renders `ProcessFlowView` using `@leitwerk-dev/workflow-graph`, the same package used by `npm run dev:workflow-graph`. The primary shortest path to `Completed` forms the main spine; side paths and cycles attach via distinct ports, and mapped LLM turns render as enclosed single activities with an internal collect junction.

## Extension UI and settings boundaries

- **Settings:** Collection tabs use searchable overviews and side-panel editors. The page refreshes its current collection once per settings notification. Each overview uses one snapshot of subjects, overrides and model availability after discovery. Overrides use revision-checked `PUT /api/settings/overrides` and preserve drafts on validation errors and 409 conflicts.
- **Extension UI:** Custom leaf-outcome renderers (`leitwerk.ui`) and `BrowserUiExtensionModule` (`registerShortcut`, `registerShellIndicator`, `onWsFrame`) operate only within declared Chronicle and shell slots. Extension UI bundles must not replace navigation or import unresolved bare specifiers (see [UI renderers](../extensions/ui-renderers.md)).

## Accessibility and layout

- Interactive controls maintain visible focus rings and minimum 44px touch targets; state indicators never rely on color alone.
- Standard pages own one viewport scroller; Process detail isolates scrolling inside the Chronicle so Turn Rail and headers stay anchored. Programmatic scroll events must not undo Turn Rail selection; manual scrolling updates selection when leaving the target.
- Cross-origin links render external markers and `rel="noopener noreferrer"`; rendered Markdown is sanitized with DOMPurify.
- Cross-browser validation runs against Chromium, Firefox (visual reference), and WebKit via Playwright.

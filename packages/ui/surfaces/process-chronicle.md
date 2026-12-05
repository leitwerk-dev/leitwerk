# Process chronicle surface

Implemented in [ProcessDetailChronicle.svelte](../src/pages/process-detail/ProcessDetailChronicle.svelte) and the [chronicle components](../src/chronicle/components). Mode: Operate, with a Read flow for process history. This brief covers the chronicle, its decision composer, and the associated waiting state in the turn rail. The page shell and global navigation retain their existing design.

## Job and direction

Operators scan what happened, read the latest result, inspect supporting detail when needed, and choose the next action. Dense history keeps results prominent. Earlier work becomes compact without losing complete short outputs. A separate composer preserves access to the waiting decision while the operator reads away from its detailed form.

The shared entry header establishes the sequence: icon, title and recorded metadata, relative timestamp and duration, then a disclosure control when needed. LLM turns share a sprinkle icon. Metadata uses the recorded model profile and reported cost when available; neither missing usage nor absent turn prompts is filled with sample data. Live turns replace duration with Running or Paused. Turn details belongs at the right of the final card footer.

## Reading history

- Initial prompts remain readable in their own quiet entry. Recorded LLM turn prompts appear as optional, single-line previews that open the full turn details.
- Completed turns do not repeat the next step's transition line; chronological order and the rail already show what ran next. Operator decision cards show the chosen action label ahead of actor attribution and submitted fields, omitting it only when it repeats the card title.
- The latest result starts expanded. Earlier rich results start as summaries with Expand result; users can expand or collapse them in place. A historical turn result of at most 240 characters stays complete and compact when it has no recorded turn prompt, line breaks, or block Markdown prefix.
- Result areas use the strongest text and a light accent surface. Create issue belongs to the durable result; compact sentences put it beside Turn details in the footer. Selected-leaf results retain their renderer or Markdown fallback, and capture errors keep their fallback details visible.
- Completed and live cards place Show reasoning immediately beside Turn details in the final footer, opening execution Trace in the process inspector. Omit Show reasoning when no details exist. Live reasoning previews, open questions, answer forms, and live stop controls remain above that footer.
- Completed startup and preparation collapse by default. Startup retains readiness and completed-check counts in its header. Starting and failed startup attempts open their details; incomplete or failed turn progress stays visible. Expanding completed progress restores ordered checklist detail, while created-change links stay visible outside the disclosure.
- Live LLM cards show Reasoning once above the preview, with a static blue indicator only while reasoning is active. Successful preparation moves to the footer as a neutral Workspace prepared disclosure without a success icon; preparation completion never claims that the LLM turn has finished. Active or failed preparation stays in the body. Paused turns and tool actions retain their explicit status without a reasoning activity indicator.
- The completed-card footer uses two top-aligned columns. Workspace prepared expands within the left column. Create issue and the detail links remain in the right column. Narrow cards with reasoning put their actions above preparation, keeping Show reasoning and Turn details together when actions wrap. Preparation expands without moving the links on desktop or mobile.
- Each item of a mapped LLM turn is a separate card and rail row. Its title appends the item label to the turn description, verbatim, and its metadata leads with Item N of M. While an item runs, the pending rail row names the next item. Distinct items never fold into Earlier updates; retries of one item group as Earlier attempts.
- External waiting without an operator action belongs to the latest matching turn card. Its collapsed disclosure combines the event count and listener failures; expanded rows keep descriptions, status, and polling details together. The desktop rail and mobile Quick nav show one associated turn with Waiting for an event and an amber clock. It stays outside repeated history and navigates to the embedded disclosure. Scrolling through either the turn or its result selects the same rail row. A wait with no recorded turn remains a standalone section and navigation row.

## Decision composer

The detailed inline action section owns the action form. When available actions are outside the reading viewport, the bottom composer presents the same selection, feedback draft, runtime settings, and preview state. It consumes space below the chronicle scroll area. It is absent while an open question needs an answer.

Actions with no form fields run immediately unless they can abort the process or are editing an existing schedule. If they offer next-turn model selection or scheduling, a split button runs with defaults on its main segment and opens inline settings above monitored events from the Options for [action label] caret. Cancel discards those settings. Actions that need input or can abort the process still open forms. A compact confirmation replaces the split controls after successful submission to run now.

The composer names the waiting decision and provides View context. The action selector uses the process's available actions, such as Adjust; a suitable text field supplies feedback. Send submits quick feedback using the selected action's accessible label and current runtime options. Actions without a quick field use their own submit label. Options opens scheduling and model controls in the detailed form; actions with complex fields use Open details.

Required-field and submission errors appear inline. Pending submission disables the controls. Switching between the composer and detailed form preserves entered feedback and selection. Command/Ctrl+Enter submits quick feedback. On narrow screens, the action and Options occupy the first row, with feedback and Send below; wide composers place these controls in one row.

## Failed turns and recovery

The current failure's recovery controls sit inside its own recorded turn card. A danger border and small failure badge mark the turn, and the shared Failed message gives the readable cause. The card starts expanded; its header disclosure leaves a compact Failed summary when closed. The body stays mounted while hidden, preserving continuation drafts and model/provider settings. Selecting the failed turn or its recovery anchor through the rail reopens it before scrolling.

The desktop rail and mobile Quick nav show one entry for the failed attempt, with its error summary. Recovery anchors select that same turn and reopen its card. Historical attempts remain separate; errors without a recorded turn keep their standalone navigation entry.

Technical details start collapsed. Heartbeat failures explain that the worker stopped responding and state the recorded interval in seconds; the original technical text remains available. The same message treatment serves standalone process and startup errors with their own guidance and recovery controls.

The retry footer explains that retry restarts the turn and exposes Retry failed turn. Supported model and provider settings live in collapsed Retry options. When enough progress was saved, an editable continuation message and Continue from saved work remain available above the footer. Pending work disables controls, unusable model selections prevent submission, and request errors stay inline. Closing either disclosure preserves the entered recovery state.

## States and constraints

Live work keeps its current action, reasoning, question handling, and inline stop confirmation. Automatic turns show author-reported progress summaries as their activity line, or Running… before a report arrives. Text-only reports have no empty checklist; long activity text wraps. LLM preparation summaries yield to model activity, and open questions retain the paused presentation. Recovery, scheduled actions, result-renderer errors, and terminal summaries retain their operational controls. Unknown metadata stays absent. The reference establishes visual hierarchy; real process records determine the content.

The inspector replaces the process content region while the Chronicle stays mounted, hidden and inert. Automatic Chronicle scrolling pauses until return. Source investigations and browser history preserve reading location, focus and drafts; Show in chronicle reveals the selected recorded execution. See [Process inspector](process-inspector.md).

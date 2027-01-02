<script lang="ts">
import { renderRichMarkdownToHtml } from "../../lib/markdown.js";
import { enhanceRichMarkdown } from "../../lib/rich-markdown-elements.js";

interface Props {
	markdown: string;
	className?: string;
	firstHeading?: 3 | 4 | 5;
}

let { markdown, className = "", firstHeading = 3 }: Props = $props();
// A refreshed row can have the same text. Keep parsing, sanitizing and diagram
// enhancement tied to the source string instead of the containing row.
const source = $derived(markdown);
</script>

<div class={`chronicle-markdown ${className}`.trim()} use:enhanceRichMarkdown={source}>
	{@html renderRichMarkdownToHtml(source, firstHeading)}
</div>

<style>
	.chronicle-markdown {
		max-width: 62ch;
		color: var(--chronicle-text);
		font-size: var(--type-body);
		line-height: 1.6;
		overflow-wrap: anywhere;
	}

	.chronicle-markdown :global(h1),
	.chronicle-markdown :global(h2),
	.chronicle-markdown :global(h3),
	.chronicle-markdown :global(h4),
	.chronicle-markdown :global(h5),
	.chronicle-markdown :global(h6) {
		margin: 0 0 12px;
		font-weight: 650;
		line-height: 1.24;
		letter-spacing: -0.01em;
		color: var(--chronicle-text);
	}

	.chronicle-markdown :global([data-depth="0"]) {
		font-size: var(--type-title-sm);
	}

	.chronicle-markdown :global([data-depth="1"]) {
		font-size: 1rem;
	}

	.chronicle-markdown :global([data-depth]:not([data-depth="0"], [data-depth="1"])) {
		font-size: var(--type-body-lg);
	}

	.chronicle-markdown :global(p),
	.chronicle-markdown :global(ul),
	.chronicle-markdown :global(ol),
	.chronicle-markdown :global(blockquote) {
		max-width: 62ch;
	}

	.chronicle-markdown :global(p),
	.chronicle-markdown :global(ul),
	.chronicle-markdown :global(ol),
	.chronicle-markdown :global(blockquote),
	.chronicle-markdown :global(pre),
	.chronicle-markdown :global(table) {
		margin: 0 0 10px;
	}

	.chronicle-markdown :global(ul),
	.chronicle-markdown :global(ol) {
		padding-left: 20px;
	}

	.chronicle-markdown :global(li + li) {
		margin-top: 4px;
	}

	.chronicle-markdown :global(blockquote) {
		margin-left: 0;
		padding: 12px 14px;
		border: 1px solid color-mix(in srgb, var(--chronicle-border) 84%, white 16%);
		border-radius: 6px;
		background: color-mix(in srgb, var(--chronicle-panel-muted) 74%, white 26%);
		color: var(--chronicle-text-muted);
	}

	.chronicle-markdown :global(pre) {
		padding: 12px 14px;
		border-radius: 6px;
		border: 1px solid color-mix(in srgb, var(--chronicle-border) 84%, white 16%);
		background: var(--chronicle-code-surface);
		white-space: pre-wrap;
		overflow-x: auto;
		color: var(--chronicle-text);
	}

	.chronicle-markdown :global(code) {
		font-family: var(--font-mono);
		font-size: var(--type-caption);
		background: var(--chronicle-code-inline);
		padding: 0.14em 0.32em;
		border-radius: 6px;
		overflow-wrap: anywhere;
		word-break: break-word;
		-webkit-box-decoration-break: clone;
		box-decoration-break: clone;
	}

	.chronicle-markdown :global(pre code) {
		background: transparent;
		padding: 0;
		font-variant-numeric: tabular-nums;
	}

	.chronicle-markdown :global(a) {
		color: var(--chronicle-link);
		text-decoration: none;
	}

	.chronicle-markdown :global(a:hover) {
		text-decoration: underline;
	}

	.chronicle-markdown :global([data-result-image]) {
		display: block;
		margin: 0 0 10px;
	}

	.chronicle-markdown :global([data-result-image] a) {
		display: block;
	}

	.chronicle-markdown :global([data-result-image] img) {
		display: block;
		max-width: 100%;
		height: auto;
		border: 1px solid color-mix(in srgb, currentColor 18%, transparent);
		border-radius: 6px;
	}

	.chronicle-markdown :global(hr) {
		border: 0;
		border-top: 1px solid var(--chronicle-border);
		margin: 12px 0;
	}

	.chronicle-markdown :global(table) {
		width: 100%;
		border-collapse: collapse;
		font-size: var(--type-body-sm);
		font-variant-numeric: tabular-nums;
	}

	.chronicle-markdown :global(th),
	.chronicle-markdown :global(td) {
		padding: 8px 10px;
		border: 1px solid var(--chronicle-border);
		text-align: left;
		vertical-align: top;
	}

	.chronicle-markdown :global(th) {
		font-weight: 600;
		background: color-mix(in srgb, var(--chronicle-panel-muted) 78%, white 22%);
	}

	.chronicle-markdown :global(*:last-child) {
		margin-bottom: 0;
	}
</style>

import { normalizeMarkdownLineEndings } from "@leitwerk-dev/domain";
import { parseManagedResultImagePath } from "@leitwerk-dev/protocol";
import createDOMPurify from "dompurify";
import MarkdownIt from "markdown-it";
import { normalizeLinkNavigation } from "./external-links.js";

function createMarkdownRenderer(options: { rich: boolean }): MarkdownIt {
	const renderer = new MarkdownIt({
		html: true,
		linkify: false,
		breaks: false,
		xhtmlOut: true,
	});
	if (!options.rich) return renderer;

	const escapeHtml = renderer.utils.escapeHtml;
	renderer.renderer.rules.image = (tokens, index) => {
		const token = tokens[index];
		const src = token?.attrGet("src") ?? "";
		if (!parseManagedResultImagePath(src)) return escapeHtml(token?.content ?? "");
		return `<span data-result-image="${escapeHtml(src)}" data-alt="${escapeHtml(token?.content ?? "")}"></span>`;
	};
	const defaultFence = renderer.renderer.rules.fence;
	renderer.renderer.rules.fence = (tokens, index, options, env, self) => {
		const token = tokens[index];
		if (token?.info.trim().split(/\s+/, 1)[0]?.toLowerCase() === "mermaid") {
			return `<div data-mermaid-source><pre><code>${escapeHtml(token.content)}</code></pre></div>`;
		}
		return defaultFence
			? defaultFence(tokens, index, options, env, self)
			: self.renderToken(tokens, index, options);
	};
	return renderer;
}

const markdownRenderer = createMarkdownRenderer({ rich: false });
const richMarkdownRenderer = createMarkdownRenderer({ rich: true });
let cachedSanitizerWindow: typeof globalThis.window | null = null;
let cachedHtmlSanitizer: ReturnType<typeof createDOMPurify> | null = null;

function getHtmlSanitizer(): ReturnType<typeof createDOMPurify> {
	const currentWindow = globalThis.window;
	if (!cachedHtmlSanitizer || cachedSanitizerWindow !== currentWindow) {
		cachedSanitizerWindow = currentWindow;
		cachedHtmlSanitizer = createDOMPurify(currentWindow);
	}
	return cachedHtmlSanitizer;
}

function sanitizeRenderedHtml(renderedHtml: string, firstHeading?: number): string {
	const htmlSanitizer = getHtmlSanitizer();
	if (!htmlSanitizer.isSupported || typeof htmlSanitizer.sanitize !== "function") {
		throw new Error("renderMarkdownToHtml requires a DOM-capable environment for DOMPurify");
	}

	const sanitizedHtml = htmlSanitizer.sanitize(renderedHtml, {
		FORBID_TAGS: [
			"audio",
			"embed",
			"iframe",
			"img",
			"object",
			"picture",
			"source",
			"track",
			"video",
		],
		FORBID_ATTR: ["poster", "srcset"],
	});
	const template = globalThis.document.createElement("template");
	template.innerHTML = sanitizedHtml;
	for (const link of template.content.querySelectorAll<HTMLAnchorElement>("a[href]")) {
		normalizeLinkNavigation(link);
	}
	if (firstHeading) {
		// Embedded Markdown lives below a section heading. Keep relative levels
		// even when a result starts with ## or a raw HTML heading.
		const headings = Array.from(template.content.querySelectorAll("h1,h2,h3,h4,h5,h6"));
		const level = (node: Element) => Number(node.localName.slice(1));
		const shallowest = headings.reduce((min, node) => Math.min(min, level(node)), 6);
		for (const node of headings) {
			const depth = level(node) - shallowest;
			const heading = document.createElement(`h${Math.min(6, firstHeading + depth)}`);
			if (node.id) heading.id = node.id;
			heading.dataset.depth = String(depth);
			while (node.firstChild) heading.append(node.firstChild);
			node.replaceWith(heading);
		}
	}
	return template.innerHTML;
}

export function renderMarkdownToHtml(markdown: string): string {
	return sanitizeRenderedHtml(markdownRenderer.render(normalizeMarkdownLineEndings(markdown), {}));
}

export function renderRichMarkdownToHtml(markdown: string, firstHeading?: 3 | 4 | 5): string {
	return sanitizeRenderedHtml(
		richMarkdownRenderer.render(normalizeMarkdownLineEndings(markdown), {}),
		firstHeading,
	);
}

export function markdownToPlainText(markdown: string): string {
	return normalizeMarkdownLineEndings(markdown)
		.replace(/<br\s*\/?>/gi, " ")
		.replace(/<\/?[^>]+>/g, " ")
		.replace(/```([\s\S]*?)```/g, (_match, code: string) => code.trim())
		.replace(/^#{1,6}\s+/gm, "")
		.replace(/^\s*[-*+]\s+/gm, "")
		.replace(/^\s*\d+\.\s+/gm, "")
		.replace(/^\s*>\s?/gm, "")
		.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/__([^_]+)__/g, "$1")
		.replace(/\*([^*]+)\*/g, "$1")
		.replace(/_([^_]+)_/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
}

export function truncateText(value: string, maxLength: number): string {
	if (value.length <= maxLength) {
		return value;
	}
	return `${value.slice(0, maxLength).trimEnd()}…`;
}

import type { WikiPage, WikiPageContent, WikiTopic } from "@leitwerk-dev/domain";
import { apiResponseError, requestJson } from "./http-client.js";

/** @internal */
export function notifyWikiUpdated(topicId: string): void {
	window.dispatchEvent(new CustomEvent("leitwerk:wiki-updated", { detail: { topicId } }));
}

/** @internal */
export function onWikiUpdated(listener: (topicId: string) => void): () => void {
	const handler = (event: Event) =>
		listener((event as CustomEvent<{ topicId: string }>).detail.topicId);
	window.addEventListener("leitwerk:wiki-updated", handler);
	return () => window.removeEventListener("leitwerk:wiki-updated", handler);
}

function wikiRequest<T extends object>(input: {
	path: string;
	init?: RequestInit;
	malformed: string;
	error: string;
}): Promise<T> {
	return requestJson<T>({ ...input, error: apiResponseError(input.error) });
}

const topicPath = (id: string) => `/api/wiki/topics/${encodeURIComponent(id)}`;
const pagePath = (topicId: string, pageId: string) =>
	`${topicPath(topicId)}/pages/${encodeURIComponent(pageId)}`;

/** @internal */
export function fetchWikiTopics(): Promise<{ topics: WikiTopic[] }> {
	return wikiRequest({
		path: "/api/wiki/topics",
		malformed: "Malformed wiki index",
		error: "Couldn't load solution wikis",
	});
}

/** @internal */
export function fetchWikiTopic(topicId: string): Promise<{ topic: WikiTopic; pages: WikiPage[] }> {
	return wikiRequest({
		path: topicPath(topicId),
		malformed: "Malformed wiki",
		error: "Couldn't load this wiki",
	});
}

/** @internal */
export function fetchWikiHistory(
	topicId: string,
	pageId: string,
): Promise<{ revisions: WikiPage[] }> {
	return wikiRequest({
		path: `${pagePath(topicId, pageId)}/history`,
		malformed: "Malformed revision history",
		error: "Couldn't load entry history",
	});
}

/** @internal */
export function deleteWikiPage(page: WikiPage): Promise<{ deleted: boolean }> {
	return wikiRequest({
		path: `${pagePath(page.topicId, page.id)}?revision=${page.revision}`,
		init: { method: "DELETE" },
		malformed: "Malformed deletion response",
		error: "Couldn't delete this entry; refresh and try again",
	});
}

/** @internal */
export function editWikiPage(
	page: WikiPage,
	content: WikiPageContent,
): Promise<{ page: WikiPage }> {
	return wikiRequest({
		path: pagePath(page.topicId, page.id),
		init: {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ...content, expectedRevision: page.revision }),
		},
		malformed: "Malformed edit response",
		error: "Couldn't save this entry. Your draft has been kept.",
	});
}

/** @internal */
export function deleteWikiGroup(topic: WikiTopic): Promise<{ deleted: boolean }> {
	return wikiRequest({
		path: `${topicPath(topic.id)}?revision=${topic.revision ?? 1}`,
		init: { method: "DELETE" },
		malformed: "Malformed group deletion response",
		error: "Couldn't delete this wiki group; refresh and try again",
	});
}

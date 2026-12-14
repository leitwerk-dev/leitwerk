import { assertResultImageStorageSegment, RESULT_IMAGE_MIME_TYPES } from "@leitwerk-dev/protocol";
import * as v from "valibot";

/** @internal */
export const WORKER_RESULT_IMAGE_WORKER_ID_HEADER = "x-leitwerk-worker-id";

/** @internal */
export const workerResultImageUploadResponseSchema = v.object({
	/** @internal */
	imageId: v.string(),
	/** @internal */
	url: v.string(),
	/** @internal */
	mimeType: v.picklist(RESULT_IMAGE_MIME_TYPES),
	/** @internal */
	byteSize: v.number(),
});

/** @internal */
export type WorkerResultImageUploadResponse = v.InferOutput<
	typeof workerResultImageUploadResponseSchema
>;

/** @internal */
export function buildWorkerResultImageUploadPath(instanceId: string, turnRecordId: string): string {
	assertResultImageStorageSegment(instanceId);
	assertResultImageStorageSegment(turnRecordId);
	return `/internal/workers/${instanceId}/turn-records/${turnRecordId}/result-images`;
}

/** @internal */
export function parseWorkerResultImageUploadResponse(
	value: unknown,
): WorkerResultImageUploadResponse | null {
	const parsed = v.safeParse(workerResultImageUploadResponseSchema, value);
	return parsed.success ? parsed.output : null;
}

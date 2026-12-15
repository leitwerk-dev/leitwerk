import type { ProcessRelation } from "@leitwerk-dev/domain";

/** @internal */
export interface TicketCreationToolSummary {
	name: string;
	displayName: string;
	titlePath?: string;
	descriptionPath?: string;
	descriptionFormat?: "plain" | "markdown";
}

/** @internal */
export type TicketResultArtifactLocator =
	| {
			/** @internal */
			kind: "turn_result";
			/** @internal */
			turnRecordId: string;
	  }
	| {
			/** @internal */
			kind: "leaf_outcome";
			/** @internal */
			leafEntryId: string;
	  };

/** @internal */
export interface TicketCreationFocus {
	kind: "whole_result" | "excerpt";
	/** Browser-selected normalized text. The server still validates the artifact. @internal */
	excerpt?: string;
}

/** @internal */
export interface LaunchTicketCreationRequestBody {
	artifact: TicketResultArtifactLocator;
	focus: TicketCreationFocus;
	additionalInstructions?: string;
	toolName: string;
	modelProfileId?: string;
}

/** @internal */
export interface LaunchTicketCreationResponseBody {
	childInstanceId: string;
	relation: ProcessRelation;
}

/** @internal */
export interface ResolveToolApprovalRequestBody {
	action: "accept" | "feedback" | "decline";
	feedback?: string;
}

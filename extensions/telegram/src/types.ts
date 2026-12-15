/** @internal */
export type TelegramParseMode = "HTML";

/** @internal */
export interface TelegramInlineKeyboardButton {
	text: string;
	callbackData: string;
}

/** @internal */
export interface TelegramReplyMarkupBase {
	inlineKeyboard?: readonly (readonly TelegramInlineKeyboardButton[])[];
	forceReply?: true;
	inputFieldPlaceholder?: string;
	selective?: boolean;
}

/** @internal */
export interface TelegramInlineKeyboard extends TelegramReplyMarkupBase {
	/** @internal */
	inlineKeyboard: readonly (readonly TelegramInlineKeyboardButton[])[];
}

/** @internal */
export interface TelegramForceReply extends TelegramReplyMarkupBase {
	/** @internal */
	forceReply: true;
}

/** @internal */
export type TelegramReplyMarkup = TelegramInlineKeyboard | TelegramForceReply;

/** @internal */
export interface TelegramUserRef {
	id: number;
	username?: string;
}

/** @internal */
export interface TelegramTextUpdate {
	messageId: number;
	chatId: string;
	messageThreadId?: number;
	from: TelegramUserRef | null;
	text: string;
}

/** @internal */
export interface TelegramCallbackUpdate {
	id: string;
	chatId: string;
	messageThreadId?: number;
	from: TelegramUserRef | null;
	data: string;
}

/** @internal */
interface TelegramForumTopicUpdate {
	messageId: number;
	chatId: string;
	messageThreadId: number;
	from: TelegramUserRef | null;
}

/** @internal */
export interface TelegramForumTopicCreatedUpdate extends TelegramForumTopicUpdate {}

/** @internal */
export interface TelegramForumTopicClosedUpdate extends TelegramForumTopicUpdate {}

/** @internal */
export type TelegramTextHandler = (update: TelegramTextUpdate) => void | Promise<void>;
/** @internal */
export type TelegramCallbackHandler = (update: TelegramCallbackUpdate) => void | Promise<void>;
/** @internal */
export type TelegramForumTopicCreatedHandler = (
	update: TelegramForumTopicCreatedUpdate,
) => void | Promise<void>;
/** @internal */
export type TelegramForumTopicClosedHandler = (
	update: TelegramForumTopicClosedUpdate,
) => void | Promise<void>;

/** @internal */
export interface TelegramSendMessageInput {
	chatId: string;
	messageThreadId?: number;
	text: string;
	parseMode?: TelegramParseMode;
	replyMarkup?: TelegramReplyMarkup;
}

/** @internal */
export interface TelegramSendFileInput {
	chatId: string;
	messageThreadId?: number;
	bytes: Uint8Array;
	filename: string;
	caption?: string;
	parseMode?: TelegramParseMode;
}

/** @internal */
export interface TelegramSentMessage {
	messageId: number;
}

/** @internal */
export interface TelegramClient {
	start(): Promise<void>;
	stop(): Promise<void>;
	createForumTopic(input: {
		/** @internal */
		chatId: string;
		/** @internal */
		name: string;
	}): Promise<{
		/** @internal */
		messageThreadId: number;
	}>;
	editForumTopic(input: {
		/** @internal */
		chatId: string;
		/** @internal */
		messageThreadId: number;
		/** @internal */
		name: string;
	}): Promise<void>;
	closeForumTopic(input: {
		/** @internal */
		chatId: string;
		/** @internal */
		messageThreadId: number;
	}): Promise<void>;
	sendMessage(input: TelegramSendMessageInput): Promise<TelegramSentMessage>;
	sendPhoto(input: TelegramSendFileInput): Promise<TelegramSentMessage>;
	sendDocument(input: TelegramSendFileInput): Promise<TelegramSentMessage>;
	answerCallbackQuery(input: {
		/** @internal */
		callbackQueryId: string;
		/** @internal */
		text?: string;
		/** @internal */
		showAlert?: boolean;
	}): Promise<void>;
	onText(handler: TelegramTextHandler): void;
	onCallback(handler: TelegramCallbackHandler): void;
	onForumTopicCreated(handler: TelegramForumTopicCreatedHandler): void;
	onForumTopicClosed(handler: TelegramForumTopicClosedHandler): void;
}

/** @internal */
export abstract class BaseTelegramClientEventRegistrar {
	/** @internal */
	protected textHandlers = new Set<TelegramTextHandler>();
	/** @internal */
	protected callbackHandlers = new Set<TelegramCallbackHandler>();
	/** @internal */
	protected forumTopicCreatedHandlers = new Set<TelegramForumTopicCreatedHandler>();
	/** @internal */
	protected forumTopicClosedHandlers = new Set<TelegramForumTopicClosedHandler>();

	/** @internal */
	onText(handler: TelegramTextHandler): void {
		this.textHandlers.add(handler);
	}

	/** @internal */
	onCallback(handler: TelegramCallbackHandler): void {
		this.callbackHandlers.add(handler);
	}

	/** @internal */
	onForumTopicCreated(handler: TelegramForumTopicCreatedHandler): void {
		this.forumTopicCreatedHandlers.add(handler);
	}

	/** @internal */
	onForumTopicClosed(handler: TelegramForumTopicClosedHandler): void {
		this.forumTopicClosedHandlers.add(handler);
	}
}

/** @internal */
export interface TelegramProcessThread {
	mode: "forum_topic";
	chatId: string;
	messageThreadId: number;
	topicName: string;
}

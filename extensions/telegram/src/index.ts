import {
	coreHostCapabilities,
	createCapabilityToken,
	type LeitwerkExtensionModule,
} from "@leitwerk-dev/process-sdk";
import { TelegramBridge } from "./bridge.js";
import { normalizeTelegramConfig } from "./config.js";
import { GrammyTelegramClient } from "./grammy-telegram-client.js";
import type { TelegramClient } from "./types.js";

/** @internal */
const telegramClientToken = createCapabilityToken<TelegramClient>("telegram:client");

/** @internal */
const manifest = {
	/** @internal */
	id: "telegram",
	/** @internal */
	version: "0.1.0",
} as const;

/** @public */
const telegramExtension: LeitwerkExtensionModule = {
	manifest,
	setupServer(api, rawConfig) {
		const configResult = normalizeTelegramConfig(rawConfig);
		if (!configResult.ok) {
			throw new Error(`Invalid telegram extension config:\n${configResult.errors.join("\n")}`);
		}
		const config = configResult.config;
		if (!config.enabled) {
			return;
		}

		const deps = api.get(coreHostCapabilities.serverSetup);
		const operatorChannel = api.get(coreHostCapabilities.operatorChannel);
		if (!deps || Array.isArray(deps) || !operatorChannel || Array.isArray(operatorChannel)) {
			return;
		}

		const providedClient = api.get(telegramClientToken);
		const client = Array.isArray(providedClient) ? providedClient[0] : providedClient;
		const telegramClient =
			client ??
			new GrammyTelegramClient({
				botToken: config.botToken,
				logger: api.logger,
			});
		if (!client) {
			api.provide(telegramClientToken, telegramClient);
		}

		const bridge = new TelegramBridge({
			config,
			deps,
			operatorChannel,
			client: telegramClient,
			logger: api.logger,
		});
		bridge.register(api.events);
		api.onStart(() => bridge.start());
		api.onStop(() => bridge.stop());
	},
};

export default telegramExtension;

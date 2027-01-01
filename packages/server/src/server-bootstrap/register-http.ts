import type { FastifyInstance } from "fastify";
import { registerApiTokenAudit } from "../auth/api-token-audit.js";
import type { AuthService } from "../auth/auth-service.js";
import { actorForRequest, requireApiActor } from "../auth/fastify-auth.js";
import { registerAuthRoutes } from "../auth/routes.js";
import type { ExtensionUiCatalog } from "../extension-ui/catalog.js";
import type { IntegrationToolRegistry } from "../integration-tool-registry.js";
import type { ProcessSessionSnapshotStore } from "../process-session-store.js";
import type { ResultImageStore } from "../result-image-store.js";
import { registerDashboardRoutes } from "../routes/dashboard.js";
import { registerInternalSessionTransferExportRoutes } from "../routes/internal-session-transfer-exports.js";
import { registerInternalWorkerSessionSnapshotRoutes } from "../routes/internal-worker-session-snapshot.js";
import { type RouteDeps, registerProcessRoutes } from "../routes/processes.js";
import { registerResultImageRoutes } from "../routes/result-images.js";
import { registerSettingsRoutes } from "../routes/settings.js";
import { registerSkillRoutes } from "../routes/skills.js";
import { registerTicketCreationRoutes } from "../routes/ticket-creation.js";
import { registerUiRendererRoutes } from "../routes/ui-renderers.js";
import { registerWatcherRoutes } from "../routes/watchers.js";
import { registerTopicWikiRoutes } from "../routes/wiki-routes.js";
import { healthBody } from "./register-websocket.js";

export function registerHttp(input: {
	app: FastifyInstance;
	isReady: () => boolean;
	deps: RouteDeps;
	processWatcherService: Parameters<typeof registerWatcherRoutes>[1]["processWatchers"];
	watcherChecks: Parameters<typeof registerWatcherRoutes>[1]["watcherChecks"];
	extensionUiCatalog: ExtensionUiCatalog;
	integrationTools: Pick<
		IntegrationToolRegistry,
		"ticketCatalog" | "resolveTicketTool" | "listTicketDestinations"
	>;
	authService: AuthService;
	sessionSnapshots: ProcessSessionSnapshotStore;
	resultImages: ResultImageStore;
	maxSessionSnapshotBytes?: number;
	extensionUiAssetCacheControl?: string;
}): void {
	registerApiTokenAudit(input.app);
	input.app.get("/api/health", async () => healthBody());
	input.app.get("/api/ready", async (_request, reply) => {
		const ready = input.isReady();
		return reply.status(ready ? 200 : 503).send({ status: ready ? "ready" : "not_ready" });
	});
	if (input.deps.sessionTransferService) {
		registerInternalSessionTransferExportRoutes(input.app, input.deps.sessionTransferService);
	}
	registerInternalWorkerSessionSnapshotRoutes({
		app: input.app,
		leases: input.deps.leases,
		processes: input.deps.processes,
		turnStarts: input.deps.turnStarts,
		turnRecords: input.deps.turnRecords,
		skills: input.deps.skills,
		events: input.deps.events,
		sessionSnapshots: input.sessionSnapshots,
		maxSnapshotBytes: input.maxSessionSnapshotBytes,
	});
	registerAuthRoutes(input.app, input.authService);
	input.app.addHook("preHandler", async (request, reply) => {
		const url = request.url.split("?", 1)[0] ?? request.url;
		if (
			!url.startsWith("/api/") ||
			url === "/api/health" ||
			url === "/api/ready" ||
			url === "/api/auth/me" ||
			url.startsWith("/api/session-transfers/") ||
			url === "/api/auth/tokens" ||
			url.startsWith("/api/auth/tokens/")
		) {
			return;
		}
		await requireApiActor(input.authService, request, reply);
	});
	registerResultImageRoutes({
		app: input.app,
		deps: input.deps,
		store: input.resultImages,
	});
	registerProcessRoutes(input.app, input.deps);
	registerDashboardRoutes(input.app, {
		...input.deps,
		processWatchers: input.processWatcherService,
	});
	if (input.deps.topicWiki)
		registerTopicWikiRoutes(input.app, input.deps.topicWiki, actorForRequest);
	if (input.deps.scopedSettingsService)
		registerSettingsRoutes(input.app, input.deps.scopedSettingsService, input.deps);
	registerWatcherRoutes(input.app, {
		processWatchers: input.processWatcherService,
		watcherChecks: input.watcherChecks,
	});
	registerTicketCreationRoutes(input.app, input.deps, input.integrationTools);
	if (input.deps.skillCatalog) {
		registerSkillRoutes(input.app, { skillCatalog: input.deps.skillCatalog });
	}
	registerUiRendererRoutes(input.app, {
		extensionUiCatalog: input.extensionUiCatalog,
		extensionUiAssetCacheControl: input.extensionUiAssetCacheControl,
	});
}

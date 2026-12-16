import { once } from "node:events";
import {
	createServer,
	type IncomingMessage,
	request,
	type Server,
	type ServerResponse,
} from "node:http";
import * as v from "valibot";
import { DeploymentError, digestPattern, generationSchema, type RuntimeState } from "./protocol.js";

/** @internal */
export async function readJsonBody(req: IncomingMessage, limit = 4096): Promise<unknown> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req.iterator({ destroyOnReturn: false })) {
		total += chunk.length;
		if (total > limit) throw new DeploymentError(413, "Request too large");
		chunks.push(chunk);
	}
	if (!total) return {};
	try {
		return JSON.parse(Buffer.concat(chunks).toString());
	} catch {
		throw new DeploymentError(400, "Invalid JSON");
	}
}

/** @internal */
export function respond(res: ServerResponse, status: number, value: unknown) {
	res.writeHead(status, {
		"content-type": "application/json",
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
	});
	res.end(JSON.stringify(value));
}

/** @internal */
export function service(
	handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
): Server {
	return createServer({ requestTimeout: 60_000, headersTimeout: 10_000 }, async (req, res) => {
		try {
			await handler(req, res);
		} catch (error) {
			if (res.destroyed) return;
			req.resume();
			if (error instanceof DeploymentError) respond(res, error.status, { error: error.message });
			else respond(res, 500, { error: "Deployment service error" });
		}
	});
}

/** @internal */
export async function listen(server: Server, address: string | { host: string; port: number }) {
	const ready = once(server, "listening");
	server.listen(typeof address === "string" ? { path: address } : address);
	await ready;
}

/** @internal */
export function port(name: string, defaultPort: number) {
	const value = Number(process.env[name] ?? defaultPort);
	if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`Invalid ${name}`);
	return value;
}

/** All commands on the private socket refer to immutable server-generated identities. @internal */
export interface Controller {
	status(): Promise<RuntimeState>;
	check(revision: string): Promise<RuntimeState>;
	activate(revision: string, generation: string): Promise<RuntimeState>;
	stop(generation: string): Promise<RuntimeState>;
}

/** @internal */
export function controlServer(runtime: Controller): Server {
	return service(async (req, res) => {
		const [, command, ...args] = (req.url ?? "").split("/");
		if (req.method !== "POST") throw new DeploymentError(405, "Expected POST");
		let status: RuntimeState;
		if (command === "status" && !args.length) status = await runtime.status();
		else if (command === "stop" && args.length === 1 && v.is(generationSchema, args[0]))
			status = await runtime.stop(args[0]);
		else if (command === "check" && args.length === 1 && digestPattern.test(args[0]))
			status = await runtime.check(args[0]);
		else if (
			command === "activate" &&
			args.length === 2 &&
			digestPattern.test(args[0]) &&
			v.is(generationSchema, args[1])
		)
			status = await runtime.activate(args[0], args[1]);
		else throw new DeploymentError(400, "Invalid control request");
		respond(res, 200, status);
	});
}

/** @internal */
export function controlClient(socketPath: string): Controller {
	const call = (path: string) =>
		new Promise<RuntimeState>((resolve, reject) => {
			const unavailable = () =>
				reject(new DeploymentError(503, "Development launcher unavailable"));
			const req = request(
				{ socketPath, path, method: "POST", signal: AbortSignal.timeout(150_000) },
				async (res) => {
					try {
						const body = (await readJsonBody(res)) as RuntimeState & { error: string };
						if (res.statusCode !== 200)
							reject(new DeploymentError(res.statusCode ?? 500, body.error));
						else resolve(body);
					} catch {
						unavailable();
					}
				},
			);
			req.on("error", unavailable);
			req.end();
		});
	return {
		status: () => call("/status"),
		check: (revision) => call(`/check/${revision}`),
		activate: (revision, generation) => call(`/activate/${revision}/${generation}`),
		stop: (generation) => call(`/stop/${generation}`),
	};
}

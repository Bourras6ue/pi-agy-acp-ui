import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const PASEO_MCP_NAMESPACE = "paseo";
export const PASEO_TOOL_SEARCH = "tool_search";
export const PASEO_TOOL_CALL = "tool_call";
export const MAX_SEARCH_RESULT_BYTES = 8_000;
const MAX_NAME_INDEX_BYTES = 2_000;
const MAX_SEARCH_RESULTS = 10;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_EXECUTOR_WAIT_MS = 10_000;

export interface PaseoToolDescriptor {
	name: string;
	description?: string;
	parameters?: unknown;
	outputSchema?: unknown;
	namespace?: { name?: string; description?: string };
}

export interface AcpHttpMcpServerConfig {
	name: string;
	type: "http";
	url: string;
	headers: Array<{ name: string; value: string }>;
}

export interface PaseoToolExecutionOutcome {
	result?: {
		content?: unknown;
		structuredContent?: unknown;
		isError?: boolean;
	};
	isError?: boolean;
}

export type PaseoToolExecutor = (
	name: string,
	args: Record<string, unknown>,
	signal?: AbortSignal,
) => Promise<PaseoToolExecutionOutcome>;

interface PendingCall {
	name: string;
	args: Record<string, unknown>;
	controller: AbortController;
	timer: ReturnType<typeof setTimeout>;
	resolve: (outcome: PaseoToolExecutionOutcome) => void;
	reject: (err: Error) => void;
}

interface JsonRpcRequest {
	jsonrpc?: string;
	id?: number | string | null;
	method?: string;
	params?: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function jsonByteLength(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
}

function buildNameIndex(names: readonly string[]): string {
	const listed: string[] = [];
	for (const name of names) {
		if (Buffer.byteLength([...listed, name].join(", "), "utf8") > MAX_NAME_INDEX_BYTES) break;
		listed.push(name);
	}
	const rest = names.length - listed.length;
	return listed.join(", ") + (rest > 0 ? ` (+${rest} more; search to find them)` : "");
}

function buildMetaTools(toolNames: readonly string[]): Array<Record<string, unknown>> {
	const suffix = toolNames.length > 0 ? ` Tools reachable this way: ${buildNameIndex(toolNames)}.` : "";
	return [
		{
			name: PASEO_TOOL_SEARCH,
			title: "Search Paseo tools",
			description:
				"Find Paseo host tools and inspect their input schemas. Search by exact tool name or keywords, then run the tool with tool_call." +
				suffix,
			inputSchema: {
				type: "object",
				properties: {
					query: { type: "string", description: "Exact tool name or keywords." },
				},
				required: ["query"],
			},
		},
		{
			name: PASEO_TOOL_CALL,
			title: "Call Paseo tool",
			description:
				"Run a Paseo host tool by exact name through the active Pi session. Call tool_search first to verify the input schema.",
			inputSchema: {
				type: "object",
				properties: {
					name: { type: "string", description: "Exact Paseo tool name." },
					arguments: { type: "object", description: "Arguments object matching the tool schema." },
				},
				required: ["name"],
			},
		},
	];
}

export function filterPaseoTools(allTools: readonly PaseoToolDescriptor[]): PaseoToolDescriptor[] {
	return allTools.filter((tool) => tool.namespace?.name === PASEO_MCP_NAMESPACE && Boolean(tool.name));
}

export function searchPaseoTools(
	tools: readonly PaseoToolDescriptor[],
	query: string,
): { matches: Array<{ name: string; description: string; inputSchema: unknown }>; truncated: boolean } {
	const q = query.trim().toLowerCase();
	const tokens = q.split(/\s+/u).filter(Boolean);
	const scored = tools
		.map((tool) => {
			const nameLower = tool.name.toLowerCase();
			const descLower = (tool.description ?? "").toLowerCase();
			if (!q) return { tool, score: 1 };
			if (nameLower === q) return { tool, score: 100 };
			if (nameLower.includes(q)) return { tool, score: 50 };
			let score = 0;
			for (const tok of tokens) {
				if (nameLower.includes(tok)) score += 10;
				else if (descLower.includes(tok)) score += 3;
			}
			return { tool, score };
		})
		.filter((item) => item.score > 0)
		.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));

	const matches: Array<{ name: string; description: string; inputSchema: unknown }> = [];
	let truncated = false;
	for (const { tool } of scored) {
		if (matches.length >= MAX_SEARCH_RESULTS) {
			truncated = true;
			break;
		}
		const candidate = {
			name: tool.name,
			description: (tool.description ?? "").slice(0, 600),
			inputSchema: isRecord(tool.parameters) ? tool.parameters : { type: "object", properties: {} },
		};
		if (matches.length > 0 && jsonByteLength({ matches: [...matches, candidate], truncated }) > MAX_SEARCH_RESULT_BYTES) {
			truncated = true;
			break;
		}
		matches.push(candidate);
	}
	return { matches, truncated };
}

function readRequestBody(req: IncomingMessage): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		req.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_BODY_BYTES) {
				chunks.length = 0;
			} else {
				chunks.push(chunk);
			}
		});
		req.once("end", () => {
			if (size > MAX_BODY_BYTES) reject(new Error("Request body too large"));
			else resolve(Buffer.concat(chunks));
		});
		req.once("error", reject);
	});
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	if (res.destroyed || res.headersSent) return;
	const text = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json",
		"content-length": Buffer.byteLength(text),
	});
	res.end(text);
}

function sendRpcResult(res: ServerResponse, id: unknown, result: unknown): void {
	sendJson(res, 200, { jsonrpc: "2.0", id, result });
}

function sendRpcError(res: ServerResponse, id: unknown, code: number, message: string, status = 200): void {
	sendJson(res, status, { jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}

function formatMcpToolResult(outcome: PaseoToolExecutionOutcome): Record<string, unknown> {
	const rawContent = Array.isArray(outcome.result?.content) ? outcome.result!.content : [];
	const content = rawContent.length > 0 ? rawContent : [{ type: "text", text: outcome.isError ? "Tool execution failed." : "ok" }];
	const isError = outcome.isError === true || outcome.result?.isError === true;
	const structured = !isError && outcome.result?.structuredContent !== undefined ? outcome.result.structuredContent : undefined;
	return {
		content,
		...(structured !== undefined ? { structuredContent: structured } : {}),
		...(isError ? { isError: true } : {}),
	};
}

/**
 * Loopback-only HTTP MCP server exposing Paseo host tools registered inside Pi
 * (namespace `paseo`) as compact `tool_search` / `tool_call` meta-tools.
 *
 * Calls execute through Pi's official `ExtensionToolContext.executeTool()` attached
 * while an `agy_tool` mirror call runs, preserving Pi validation, hooks, and caller
 * identity without reading external tokens or temp files.
 */
export class PaseoMcpBridge {
	private server?: Server;
	private listenUrl?: string;
	private readonly authHeaderValue: string;
	private readonly expectedAuthBuf: Buffer;
	private readonly getTools: () => readonly PaseoToolDescriptor[];
	private readonly executorWaitMs: number;
	private readonly executors: PaseoToolExecutor[] = [];
	private readonly pending: PendingCall[] = [];
	private startPromise?: Promise<AcpHttpMcpServerConfig | undefined>;
	private closed = false;

	constructor(options: {
		getTools: () => readonly PaseoToolDescriptor[];
		executorWaitMs?: number;
	}) {
		this.getTools = options.getTools;
		this.executorWaitMs = options.executorWaitMs ?? DEFAULT_EXECUTOR_WAIT_MS;
		const token = randomBytes(32).toString("base64url");
		this.authHeaderValue = `Bearer ${token}`;
		this.expectedAuthBuf = Buffer.from(this.authHeaderValue);
	}

	get url(): string | undefined {
		return this.listenUrl;
	}

	get isListening(): boolean {
		return Boolean(this.server?.listening && this.listenUrl && !this.closed);
	}

	availableToolNames(): string[] {
		return filterPaseoTools(this.getTools()).map((tool) => tool.name);
	}

	getServerConfig(): AcpHttpMcpServerConfig | undefined {
		if (!this.isListening || !this.listenUrl) return undefined;
		return {
			name: PASEO_MCP_NAMESPACE,
			type: "http",
			url: this.listenUrl,
			headers: [{ name: "Authorization", value: this.authHeaderValue }],
		};
	}

	async ensureStarted(): Promise<AcpHttpMcpServerConfig | undefined> {
		if (this.closed) return undefined;
		if (this.availableToolNames().length === 0) return undefined;
		if (this.isListening) return this.getServerConfig();
		if (this.startPromise) return await this.startPromise;

		this.startPromise = (async () => {
			const server = createServer((req, res) => {
				void this.handleHttp(req, res);
			});
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(0, "127.0.0.1", () => {
					server.off("error", reject);
					resolve();
				});
			});
			if (this.closed) {
				await new Promise<void>((resolve) => server.close(() => resolve()));
				return undefined;
			}
			const addr = server.address() as AddressInfo | null;
			if (!addr) {
				await new Promise<void>((resolve) => server.close(() => resolve()));
				return undefined;
			}
			this.server = server;
			this.listenUrl = `http://127.0.0.1:${addr.port}/mcp`;
			return this.getServerConfig();
		})();

		try {
			return await this.startPromise;
		} finally {
			this.startPromise = undefined;
		}
	}

	attachExecutor(executor: PaseoToolExecutor): () => void {
		this.executors.push(executor);
		this.drainPending(executor);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const idx = this.executors.lastIndexOf(executor);
			if (idx >= 0) this.executors.splice(idx, 1);
		};
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		while (this.pending.length > 0) {
			const call = this.pending.shift()!;
			clearTimeout(call.timer);
			call.controller.abort(new Error("Paseo MCP bridge closed"));
			call.reject(new Error("Paseo MCP bridge closed"));
		}
		this.executors.length = 0;
		const server = this.server;
		this.server = undefined;
		this.listenUrl = undefined;
		if (server) {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	}

	private isAuthorized(req: IncomingMessage): boolean {
		const raw = req.headers.authorization;
		if (typeof raw !== "string") return false;
		const received = Buffer.from(raw);
		if (received.length !== this.expectedAuthBuf.length) return false;
		return timingSafeEqual(received, this.expectedAuthBuf);
	}

	private dispatchCall(call: PendingCall, executor: PaseoToolExecutor): void {
		clearTimeout(call.timer);
		void executor(call.name, call.args, call.controller.signal).then(call.resolve, (err) => {
			call.reject(err instanceof Error ? err : new Error(String(err)));
		});
	}

	private drainPending(executor: PaseoToolExecutor): void {
		while (this.pending.length > 0) {
			const call = this.pending.shift()!;
			this.dispatchCall(call, executor);
		}
	}

	private invokePaseoTool(name: string, args: Record<string, unknown>, req: IncomingMessage): Promise<PaseoToolExecutionOutcome> {
		const executor = this.executors.at(-1);
		const controller = new AbortController();
		const onClose = () => {
			if (!controller.signal.aborted) controller.abort(new Error("MCP client disconnected"));
		};
		req.once("aborted", onClose);

		const cleanupListener = () => req.off("aborted", onClose);

		if (executor) {
			return executor(name, args, controller.signal).finally(cleanupListener);
		}

		return new Promise<PaseoToolExecutionOutcome>((resolve, reject) => {
			const timer = setTimeout(() => {
				const idx = this.pending.indexOf(entry);
				if (idx >= 0) this.pending.splice(idx, 1);
				reject(
					new Error(
						"No active Pi tool call context available for Paseo tool execution. Keep `/agy tool-activity native` enabled.",
					),
				);
			}, this.executorWaitMs);
			timer.unref?.();

			const entry: PendingCall = {
				name,
				args,
				controller,
				timer,
				resolve,
				reject,
			};
			this.pending.push(entry);
		}).finally(cleanupListener);
	}

	private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const pathname = (req.url ?? "").split("?", 1)[0];
		if (pathname !== "/mcp") {
			sendJson(res, 404, { error: "Not found" });
			return;
		}
		if (!this.isAuthorized(req)) {
			sendJson(res, 401, { error: "Unauthorized" });
			return;
		}
		if (req.method !== "POST") {
			sendJson(res, 405, { error: "Method not allowed" });
			return;
		}

		let parsed: JsonRpcRequest;
		try {
			const raw = await readRequestBody(req);
			const json = JSON.parse(raw.toString("utf8"));
			if (!isRecord(json)) throw new Error("Invalid JSON-RPC payload");
			parsed = json as JsonRpcRequest;
		} catch (err) {
			sendRpcError(res, null, -32700, err instanceof Error ? err.message : "Parse error", 400);
			return;
		}

		// JSON-RPC notifications omit `id`.
		if (parsed.id === undefined) {
			res.writeHead(202);
			res.end();
			return;
		}

		const id = parsed.id;
		const method = typeof parsed.method === "string" ? parsed.method : "";
		const params = isRecord(parsed.params) ? parsed.params : {};

		if (method === "initialize") {
			sendRpcResult(res, id, {
				protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05",
				capabilities: { tools: {} },
				serverInfo: { name: PASEO_MCP_NAMESPACE, version: "0.4.0" },
			});
			return;
		}
		if (method === "ping") {
			sendRpcResult(res, id, {});
			return;
		}
		if (method === "tools/list") {
			const names = this.availableToolNames();
			sendRpcResult(res, id, { tools: buildMetaTools(names) });
			return;
		}
		if (method === "tools/call") {
			await this.handleToolCall(res, id, params, req);
			return;
		}
		// Includes `server/discover`, which `agy acp` probes prior to `initialize`.
		sendRpcError(res, id, -32601, `Method not found: ${method || "(empty)"}`);
	}

	private async handleToolCall(
		res: ServerResponse,
		id: unknown,
		params: Record<string, unknown>,
		req: IncomingMessage,
	): Promise<void> {
		const metaName = typeof params.name === "string" ? params.name : "";
		const metaArgs = isRecord(params.arguments) ? params.arguments : {};
		const paseoTools = filterPaseoTools(this.getTools());

		if (metaName === PASEO_TOOL_SEARCH) {
			const query = typeof metaArgs.query === "string" ? metaArgs.query : "";
			const found = searchPaseoTools(paseoTools, query);
			sendRpcResult(res, id, {
				content: [{ type: "text", text: JSON.stringify(found, null, 2) }],
			});
			return;
		}

		if (metaName === PASEO_TOOL_CALL) {
			const targetName = typeof metaArgs.name === "string" ? metaArgs.name.trim() : "";
			const targetArgs = isRecord(metaArgs.arguments) ? metaArgs.arguments : {};
			if (!targetName || !paseoTools.some((tool) => tool.name === targetName)) {
				sendRpcResult(res, id, {
					content: [{ type: "text", text: `Unknown or non-Paseo tool: ${targetName || "(empty)"}. Use tool_search first.` }],
					isError: true,
				});
				return;
			}
			try {
				const outcome = await this.invokePaseoTool(targetName, targetArgs, req);
				sendRpcResult(res, id, formatMcpToolResult(outcome));
			} catch (err) {
				sendRpcResult(res, id, {
					content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
					isError: true,
				});
			}
			return;
		}

		sendRpcResult(res, id, {
			content: [{ type: "text", text: `Unknown meta-tool: ${metaName || "(empty)"}. Use tool_search or tool_call.` }],
			isError: true,
		});
	}
}

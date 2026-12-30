import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
	MAX_SEARCH_RESULT_BYTES,
	PaseoMcpBridge,
	searchPaseoTools,
	type PaseoToolDescriptor,
} from "../src/paseo-mcp-bridge.ts";
import { classifyMirrorTool, type ToolCallSnapshot } from "../src/tool-bridge.ts";

const sampleTools: PaseoToolDescriptor[] = [
	{
		name: "list_profiles",
		description: "List configured Paseo agent profiles.",
		parameters: { type: "object", properties: {} },
		namespace: { name: "paseo" },
	},
	{
		name: "create_agent",
		description: "Create a Paseo agent or subagent in a workspace.",
		parameters: {
			type: "object",
			properties: {
				title: { type: "string" },
				provider: { type: "string" },
				initialPrompt: { type: "string" },
			},
			required: ["title", "provider", "initialPrompt"],
		},
		namespace: { name: "paseo" },
	},
	{
		name: "bash",
		description: "Non-Paseo built-in tool that must never be exposed.",
		parameters: { type: "object", properties: { command: { type: "string" } } },
	},
];

async function postRpc(url: string, auth: string | undefined, payload: unknown): Promise<{ status: number; json?: any }> {
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (auth) headers.authorization = auth;
	const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(payload) });
	const text = await res.text();
	return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

describe("PaseoMcpBridge", () => {
	let bridge: PaseoMcpBridge | undefined;

	afterEach(async () => {
		if (bridge) {
			await bridge.close();
			bridge = undefined;
		}
	});

	it("handles auth, server/discover, initialize, notifications, and meta-tool listing", async () => {
		bridge = new PaseoMcpBridge({ getTools: () => sampleTools });
		const cfg = await bridge.ensureStarted();
		assert.ok(cfg);
		assert.equal(cfg.name, "paseo");
		assert.equal(cfg.type, "http");
		assert.match(cfg.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/u);
		const auth = cfg.headers[0]!.value;

		const unauth = await postRpc(cfg.url, undefined, { jsonrpc: "2.0", id: 1, method: "ping" });
		assert.equal(unauth.status, 401);

		const discover = await postRpc(cfg.url, auth, { jsonrpc: "2.0", id: 1, method: "server/discover" });
		assert.equal(discover.status, 200);
		assert.equal(discover.json.error.code, -32601);

		const init = await postRpc(cfg.url, auth, {
			jsonrpc: "2.0",
			id: 2,
			method: "initialize",
			params: { protocolVersion: "2024-11-05" },
		});
		assert.equal(init.json.result.capabilities.tools !== undefined, true);

		const notif = await postRpc(cfg.url, auth, { jsonrpc: "2.0", method: "notifications/initialized" });
		assert.equal(notif.status, 202);

		const list = await postRpc(cfg.url, auth, { jsonrpc: "2.0", id: 3, method: "tools/list" });
		const names = list.json.result.tools.map((t: { name: string }) => t.name);
		assert.deepEqual(names, ["tool_search", "tool_call"]);
		assert.ok(list.json.result.tools[0].description.includes("list_profiles"));
		assert.ok(list.json.result.tools[0].description.includes("create_agent"));
		assert.ok(!list.json.result.tools[0].description.includes("bash"));
	});

	it("searches Paseo tools within size cap and rejects non-Paseo tool execution", async () => {
		const bigTools: PaseoToolDescriptor[] = Array.from({ length: 15 }, (_, idx) => ({
			name: `paseo_tool_${idx}`,
			description: `tool description ${idx} `.repeat(20),
			parameters: { type: "object", properties: { payload: { type: "string", description: "x".repeat(1200) } } },
			namespace: { name: "paseo" },
		}));
		const found = searchPaseoTools(bigTools, "paseo_tool");
		assert.ok(Buffer.byteLength(JSON.stringify(found), "utf8") <= MAX_SEARCH_RESULT_BYTES);
		assert.equal(found.truncated, true);

		bridge = new PaseoMcpBridge({ getTools: () => sampleTools, executorWaitMs: 200 });
		const cfg = await bridge.ensureStarted();
		const auth = cfg!.headers[0]!.value;

		const rejected = await postRpc(cfg!.url, auth, {
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: "tool_call", arguments: { name: "bash", arguments: { command: "echo nope" } } },
		});
		assert.equal(rejected.json.result.isError, true);
		assert.match(rejected.json.result.content[0].text, /Unknown or non-Paseo tool/u);
	});

	it("queues tool_call until agy_tool attaches Pi ctx.executeTool and returns structured result", async () => {
		bridge = new PaseoMcpBridge({ getTools: () => sampleTools, executorWaitMs: 2_000 });
		const cfg = await bridge.ensureStarted();
		const auth = cfg!.headers[0]!.value;

		const callPromise = postRpc(cfg!.url, auth, {
			jsonrpc: "2.0",
			id: 5,
			method: "tools/call",
			params: {
				name: "tool_call",
				arguments: { name: "list_profiles", arguments: { includeHidden: false } },
			},
		});

		await new Promise((r) => setTimeout(r, 40));
		const seen: Array<{ name: string; args: Record<string, unknown> }> = [];
		const release = bridge.attachExecutor(async (name, args) => {
			seen.push({ name, args });
			return {
				result: {
					content: [{ type: "text", text: JSON.stringify({ profiles: ["bot-chunniuma"] }) }],
					structuredContent: { profiles: ["bot-chunniuma"] },
				},
			};
		});

		try {
			const res = await callPromise;
			assert.deepEqual(seen, [{ name: "list_profiles", args: { includeHidden: false } }]);
			assert.equal(res.json.result.isError, undefined);
			assert.deepEqual(res.json.result.structuredContent, { profiles: ["bot-chunniuma"] });
		} finally {
			release();
		}
	});

	it("classifies ACP `MCP Tool tool_search` as agy_tool instead of agy_search even with rawInput.query", () => {
		const snap: ToolCallSnapshot = {
			toolCallId: "call_1",
			title: "MCP Tool tool_search",
			status: "in_progress",
			rawInput: { query: "create_agent" },
			locations: [],
			textBlocks: [],
			diffBlocks: [],
			hasExplicitContent: false,
		};
		assert.equal(classifyMirrorTool(snap), "agy_tool");
	});
});

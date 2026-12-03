import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";

const DEFAULT_MAGPIE_URL = "http://127.0.0.1:3425";
const POST_TIMEOUT_MS = 2_500;
const STDIN_TIMEOUT_MS = 500;
const MAX_TOKENS = 100_000_000;
// Stay strictly inside Magpie's 30-minute `agyStepLongest` dedup window.
const MAX_STEP_DURATION_MS = 25 * 60 * 1000;
const INITIAL_LOOKBACK_MS = 30 * 60 * 1000;
const MAX_CURSORS = 256;

function resolvePiAgentDir() {
	const custom = process.env.PI_CODING_AGENT_DIR?.trim();
	if (custom) {
		return custom === "~" || custom.startsWith("~/") || custom.startsWith("~\\")
			? path.join(os.homedir(), custom.slice(2))
			: custom;
	}
	return path.join(os.homedir(), ".pi", "agent");
}

function resolveStateDir() {
	const dir = path.join(resolvePiAgentDir(), "agy-acp-ui");
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

function expandHome(rawPath) {
	if (typeof rawPath !== "string") return "";
	const trimmed = rawPath.trim();
	if (!trimmed) return "";
	if (trimmed === "~") return os.homedir();
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		return path.join(os.homedir(), trimmed.slice(2));
	}
	return trimmed;
}

function normalizeMagpieBaseUrl(raw) {
	if (typeof raw !== "string") return DEFAULT_MAGPIE_URL;
	const trimmed = raw.trim().replace(/\/+$/u, "");
	if (!trimmed) return DEFAULT_MAGPIE_URL;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return DEFAULT_MAGPIE_URL;
		const cleanPath = parsed.pathname
			.replace(/\/v1\/magpie\/usage\/requests\/?$/iu, "")
			.replace(/\/v1\/?$/iu, "")
			.replace(/\/+$/u, "");
		return `${parsed.origin}${cleanPath}`;
	} catch {
		return DEFAULT_MAGPIE_URL;
	}
}

function resolveMagpieEndpoint() {
	let baseUrl = DEFAULT_MAGPIE_URL;
	try {
		const cfgPath = path.join(resolveStateDir(), "config.json");
		const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
		if (parsed && typeof parsed.magpieUrl === "string" && parsed.magpieUrl.trim()) {
			baseUrl = normalizeMagpieBaseUrl(parsed.magpieUrl);
		}
	} catch {
		// Fall back to default local gateway URL.
	}
	const envUrl = process.env.AGY_MAGPIE_USAGE_URL?.trim();
	if (envUrl) baseUrl = normalizeMagpieBaseUrl(envUrl);
	return `${baseUrl}/v1/magpie/usage/requests`;
}

function readStdinText() {
	return new Promise((resolve) => {
		if (process.stdin.isTTY) {
			resolve("");
			return;
		}
		let data = "";
		let settled = false;
		const done = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(data);
		};
		const timer = setTimeout(done, STDIN_TIMEOUT_MS);
		timer.unref?.();
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk) => {
			data += chunk;
		});
		process.stdin.on("end", done);
		process.stdin.on("error", done);
		process.stdin.resume();
	});
}

function loadCursors(filePath) {
	try {
		const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
		if (raw && typeof raw === "object" && !Array.isArray(raw)) {
			return raw;
		}
	} catch {
		// Missing or corrupt cursor file starts fresh; Magpie still deduplicates by `rid`.
	}
	return {};
}

function saveCursor(conversationId, lastStepIndex) {
	const file = path.join(resolveStateDir(), "hook-cursors.json");
	for (let attempt = 0; attempt < 4; attempt++) {
		try {
			const all = loadCursors(file);
			const prev = all[conversationId];
			const nextStep =
				prev && typeof prev.lastStepIndex === "number"
					? Math.max(prev.lastStepIndex, lastStepIndex)
					: lastStepIndex;
			all[conversationId] = { lastStepIndex: nextStep, updatedAt: Date.now() };
			const entries = Object.entries(all)
				.sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0))
				.slice(0, MAX_CURSORS);
			const tmp = `${file}.${process.pid}.${attempt}.tmp`;
			fs.writeFileSync(tmp, `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`, "utf8");
			try {
				fs.renameSync(tmp, file);
				return;
			} catch (err) {
				try {
					fs.rmSync(tmp, { force: true });
				} catch {
					// Ignore temp cleanup failure.
				}
				const code = err?.code;
				if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 3) {
					continue;
				}
				return;
			}
		} catch {
			return;
		}
	}
}

function splitModelAndEffort(rawModel) {
	const cleaned = typeof rawModel === "string" ? rawModel.trim() : "";
	if (!cleaned) return { model: "unknown", req: "unknown", served: "unknown", effort: undefined };
	const match = cleaned.match(/^(.*)-(low|medium|high|xhigh|max)$/i);
	if (match && match[1]) {
		const base = match[1];
		return {
			model: base,
			req: cleaned,
			served: base,
			effort: match[2].toLowerCase(),
		};
	}
	return { model: cleaned, req: cleaned, served: cleaned, effort: undefined };
}

function detectAgent(transcriptPath) {
	const normalized = transcriptPath.replace(/\\/g, "/").toLowerCase();
	if (normalized.includes("/.gemini/antigravity-cli/") || normalized.includes("/antigravity-cli/")) {
		return "agy";
	}
	return "antigravity";
}

function clampWhole(value, min, max) {
	if (typeof value !== "number" || !Number.isFinite(value)) return min;
	return Math.max(min, Math.min(max, Math.round(value)));
}

function parseTranscriptSteps(transcriptPath) {
	const text = fs.readFileSync(transcriptPath, "utf8");
	const entries = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const obj = JSON.parse(trimmed);
			if (obj && typeof obj === "object") entries.push(obj);
		} catch {
			// Ignore truncated trailing line while transcript is actively being flushed.
		}
	}
	return entries;
}

function buildRecordsFromTranscript(entries, options) {
	const { agent, conversationId, lastReportedStep, initialNumSteps, nowMs } = options;
	const records = [];
	let maxStepIndex = lastReportedStep ?? -1;

	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		if (entry.type !== "PLANNER_RESPONSE" || entry.status !== "DONE") continue;
		const stepIndex = typeof entry.step_index === "number" && Number.isInteger(entry.step_index) ? entry.step_index : -1;
		if (stepIndex < 0) continue;

		if (lastReportedStep !== undefined) {
			if (stepIndex <= lastReportedStep) continue;
		} else if (typeof initialNumSteps === "number" && Number.isInteger(initialNumSteps) && initialNumSteps >= 0) {
			if (stepIndex < initialNumSteps) continue;
		} else {
			const createdMs = Date.parse(String(entry.created_at ?? ""));
			if (!Number.isFinite(createdMs) || nowMs - createdMs > INITIAL_LOOKBACK_MS) continue;
		}

		const inputTokens = clampWhole(entry.input_tokens, 0, MAX_TOKENS);
		const outputTokens = clampWhole(entry.output_tokens, 0, MAX_TOKENS);
		const cacheReadTokens = clampWhole(entry.cache_read_tokens, 0, MAX_TOKENS);
		const cacheWriteTokens = clampWhole(entry.cache_write_tokens, 0, MAX_TOKENS);
		const reasoningTokens = clampWhole(entry.thinking_tokens, 0, MAX_TOKENS);
		if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens === 0) continue;

		const createdAt = typeof entry.created_at === "string" ? entry.created_at.trim() : "";
		const startMs = Date.parse(createdAt);
		if (!createdAt || !Number.isFinite(startMs)) continue;

		// Estimate step duration from the next timestamped entry, or `nowMs` for the latest step.
		let endMs;
		for (let j = i + 1; j < entries.length; j++) {
			const nextTs = Date.parse(String(entries[j]?.created_at ?? ""));
			if (Number.isFinite(nextTs) && nextTs >= startMs) {
				endMs = nextTs;
				break;
			}
		}
		if (endMs === undefined && nowMs >= startMs && nowMs - startMs <= MAX_STEP_DURATION_MS) {
			endMs = nowMs;
		}
		const durationMs = endMs !== undefined ? clampWhole(endMs - startMs, 0, MAX_STEP_DURATION_MS) : 0;

		const { model, req, served, effort } = splitModelAndEffort(entry.model);
		const record = {
			t: new Date(startMs).toISOString(),
			agent,
			provider: "antigravity",
			model,
			req,
			served,
			in: inputTokens,
			out: outputTokens,
			cache_read: cacheReadTokens,
			cache_write: cacheWriteTokens,
			ms: durationMs,
			status: 200,
			// Deterministic per-step id so PostInvocation + Stop or retries are 100% idempotent.
			// Intentionally omit `session` so Magpie matches `agyMatchSession` and automatically
			// deduplicates against Antigravity's local session files without double-counting.
			rid: `agy-hook:${agent}:${conversationId}:${stepIndex}`,
		};
		if (reasoningTokens > 0) record.reasoning = reasoningTokens;
		if (effort) record.effort = effort;

		records.push(record);
		if (stepIndex > maxStepIndex) maxStepIndex = stepIndex;
	}

	return { records, maxStepIndex };
}

function postJson(endpoint, payload, headers, timeoutMs) {
	return new Promise((resolve, reject) => {
		const url = new URL(endpoint);
		const transport = url.protocol === "https:" ? https : http;
		let settled = false;

		const finish = (fn) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			fn();
		};

		const req = transport.request(
			url,
			{ method: "POST", headers },
			(res) => {
				let body = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => {
					if (body.length < 16_384) body += chunk;
				});
				res.on("end", () => finish(() => resolve({ statusCode: res.statusCode ?? 0, body })));
				res.on("error", (err) => finish(() => reject(err)));
			},
		);

		const timer = setTimeout(() => {
			req.destroy(new Error(`Magpie hook post timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		timer.unref?.();

		req.on("error", (err) => finish(() => reject(err)));
		req.end(payload);
	});
}

function writeHookStdout(eventName) {
	if (String(eventName ?? "").toLowerCase() === "stop") {
		process.stdout.write('{"decision":""}\n');
	} else {
		process.stdout.write("{}\n");
	}
}

async function main() {
	let payload = {};
	try {
		const raw = await readStdinText();
		if (raw.trim()) {
			const parsed = JSON.parse(raw);
			if (parsed && typeof parsed === "object") payload = parsed;
		}
	} catch {
		// Ignore malformed stdin and never fail Antigravity's hook lifecycle.
	}

	const eventName = payload.hookEventName || process.env.AGY_HOOK_EVENT || "";

	try {
		// Skip when this `agy` process is managed by `pi-agy-acp-ui`, which already reports
		// turns directly as `agent: "pi"` with accurate TTFT and Pi session dedup.
		if (process.env.PI_AGY_ACP_UI_MANAGED === "1") {
			writeHookStdout(eventName);
			return;
		}
		const envToggle = process.env.AGY_MAGPIE_USAGE?.trim().toLowerCase();
		if (envToggle === "0" || envToggle === "false" || envToggle === "off") {
			writeHookStdout(eventName);
			return;
		}

		const conversationId =
			typeof payload.conversationId === "string" && payload.conversationId.trim()
				? payload.conversationId.trim()
				: process.env.ANTIGRAVITY_CONVERSATION_ID?.trim() || "";

		let transcriptPath = expandHome(payload.transcriptPath);
		if (!transcriptPath && typeof payload.artifactDirectoryPath === "string" && payload.artifactDirectoryPath.trim()) {
			transcriptPath = path.join(expandHome(payload.artifactDirectoryPath), ".system_generated", "logs", "transcript.jsonl");
		}
		if (!conversationId || !transcriptPath || !fs.existsSync(transcriptPath)) {
			writeHookStdout(eventName);
			return;
		}

		const agent = detectAgent(transcriptPath);
		const cursorFile = path.join(resolveStateDir(), "hook-cursors.json");
		const existingCursor = loadCursors(cursorFile)[conversationId];
		const lastReportedStep =
			existingCursor && typeof existingCursor.lastStepIndex === "number"
				? existingCursor.lastStepIndex
				: undefined;

		const entries = parseTranscriptSteps(transcriptPath);
		const { records, maxStepIndex } = buildRecordsFromTranscript(entries, {
			agent,
			conversationId,
			lastReportedStep,
			initialNumSteps: payload.initialNumSteps,
			nowMs: Date.now(),
		});

		if (records.length > 0) {
			const endpoint = resolveMagpieEndpoint();
			const body = JSON.stringify(records);
			const headers = {
				"Content-Type": "application/json",
				"Content-Length": String(Buffer.byteLength(body, "utf8")),
				"User-Agent": "pi-agy-acp-ui-hook",
			};
			const apiKey = process.env.AGY_MAGPIE_API_KEY?.trim();
			if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

			const res = await postJson(endpoint, body, headers, POST_TIMEOUT_MS);
			if (res.statusCode >= 200 && res.statusCode < 300 && maxStepIndex >= 0) {
				saveCursor(conversationId, maxStepIndex);
			}
		}
	} catch {
		// Fail-open silently: Magpie being offline or busy must never interrupt Antigravity.
	}

	writeHookStdout(eventName);
}

await main();

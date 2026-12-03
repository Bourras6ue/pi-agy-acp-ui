import { randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";

export const DEFAULT_MAGPIE_URL = "http://127.0.0.1:3425";
const DEFAULT_REPORT_TIMEOUT_MS = 2_500;
const MAX_TOKENS = 100_000_000;
const MAX_MILLIS = 24 * 60 * 60 * 1000;
const MAX_TEXT_BYTES = 256;
const MAX_ERR_BYTES = 4_096;

export interface MagpieUsageConfig {
	enabled: boolean;
	baseUrl: string;
}

export interface MagpieTurnTelemetry {
	turnStartMs: number;
	turnEndMs: number;
	firstContentAtMs?: number;
	firstTextAtMs?: number;
	modelId: string;
	effort?: string;
	sessionId?: string;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	reasoningTokens: number;
	status: number;
	errorMessage?: string;
	rid?: string;
}

/**
 * Exact wire shape accepted by Magpie `POST /v1/magpie/usage/requests`.
 * Contains strictly accounting metadata — never prompts, replies, tool payloads, or credentials.
 */
export interface MagpieUsageIngestRecord {
	t: string;
	agent: string;
	provider: string;
	model: string;
	req?: string;
	served?: string;
	in?: number;
	out?: number;
	cache_read?: number;
	cache_write?: number;
	reasoning?: number;
	ms?: number;
	ttft_ms?: number;
	first_text_ms?: number;
	status: number;
	rid: string;
	effort?: string;
	session?: string;
	err?: string;
}

export interface MagpieReporterStats {
	accepted: number;
	skipped: number;
	failed: number;
	lastReportedAt?: number;
	lastOutcome?: string;
	lastError?: string;
}

function clampWhole(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min;
	return Math.max(min, Math.min(max, Math.round(value)));
}

function truncateUtf8(value: string, maxBytes: number): string {
	const cleaned = value.trim();
	if (!cleaned) return "";
	if (Buffer.byteLength(cleaned, "utf8") <= maxBytes) return cleaned;
	let end = cleaned.length;
	while (end > 0 && Buffer.byteLength(cleaned.slice(0, end), "utf8") > maxBytes) {
		end = Math.max(0, end - Math.ceil((Buffer.byteLength(cleaned.slice(0, end), "utf8") - maxBytes) / 2));
	}
	return cleaned.slice(0, end);
}

export function normalizeMagpieBaseUrl(raw: unknown): string {
	if (typeof raw !== "string") return DEFAULT_MAGPIE_URL;
	const trimmed = raw.trim().replace(/\/+$/u, "");
	if (!trimmed) return DEFAULT_MAGPIE_URL;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return DEFAULT_MAGPIE_URL;
		// Strip trailing /v1 or /v1/magpie/usage/requests if pasted verbatim.
		const cleanPath = parsed.pathname
			.replace(/\/v1\/magpie\/usage\/requests\/?$/iu, "")
			.replace(/\/v1\/?$/iu, "")
			.replace(/\/+$/u, "");
		return `${parsed.origin}${cleanPath}`;
	} catch {
		return DEFAULT_MAGPIE_URL;
	}
}

export function resolveEffectiveMagpieConfig(saved: MagpieUsageConfig): MagpieUsageConfig {
	const envToggle = process.env.AGY_MAGPIE_USAGE?.trim().toLowerCase();
	let enabled = saved.enabled;
	if (envToggle === "0" || envToggle === "false" || envToggle === "off") enabled = false;
	else if (envToggle === "1" || envToggle === "true" || envToggle === "on") enabled = true;

	const envUrl = process.env.AGY_MAGPIE_USAGE_URL?.trim();
	const baseUrl = normalizeMagpieBaseUrl(envUrl || saved.baseUrl);
	return { enabled, baseUrl };
}

export function buildMagpieUsageEndpoint(baseUrl: string): string {
	return `${normalizeMagpieBaseUrl(baseUrl)}/v1/magpie/usage/requests`;
}

export function buildMagpieUsageRecord(turn: MagpieTurnTelemetry): MagpieUsageIngestRecord {
	const startMs = Number.isFinite(turn.turnStartMs) ? turn.turnStartMs : Date.now();
	const endMs = Number.isFinite(turn.turnEndMs) && turn.turnEndMs >= startMs ? turn.turnEndMs : startMs;
	const ms = clampWhole(endMs - startMs, 0, MAX_MILLIS);

	let ttftMs: number | undefined;
	if (typeof turn.firstContentAtMs === "number" && Number.isFinite(turn.firstContentAtMs)) {
		ttftMs = clampWhole(turn.firstContentAtMs - startMs, 0, ms);
	}

	let firstTextMs: number | undefined;
	if (typeof turn.firstTextAtMs === "number" && Number.isFinite(turn.firstTextAtMs)) {
		const lowerBound = ttftMs ?? 0;
		firstTextMs = clampWhole(turn.firstTextAtMs - startMs, lowerBound, ms);
		if (ttftMs === undefined) {
			ttftMs = firstTextMs;
		}
	}

	const model = truncateUtf8(turn.modelId, MAX_TEXT_BYTES) || "unknown";
	const req = truncateUtf8(`agy/${model}`, MAX_TEXT_BYTES);
	const status = clampWhole(turn.status, 100, 599);
	const rid = truncateUtf8(turn.rid || `agy-acp-${randomUUID()}`, MAX_TEXT_BYTES);

	const record: MagpieUsageIngestRecord = {
		// Start timestamp so Magpie's `t + ms` aligns with Pi's assistant entry timestamp
		// for automatic deduplication against Pi's local session log reader.
		t: new Date(startMs).toISOString(),
		agent: "pi",
		provider: "antigravity",
		model,
		req,
		served: model,
		in: clampWhole(turn.inputTokens, 0, MAX_TOKENS),
		out: clampWhole(turn.outputTokens, 0, MAX_TOKENS),
		cache_read: clampWhole(turn.cacheReadTokens, 0, MAX_TOKENS),
		cache_write: clampWhole(turn.cacheWriteTokens, 0, MAX_TOKENS),
		ms,
		status,
		rid,
	};

	const reasoning = clampWhole(turn.reasoningTokens, 0, MAX_TOKENS);
	if (reasoning > 0) record.reasoning = reasoning;
	if (ttftMs !== undefined) record.ttft_ms = ttftMs;
	if (firstTextMs !== undefined) record.first_text_ms = firstTextMs;

	const effort = turn.effort ? truncateUtf8(turn.effort, MAX_TEXT_BYTES) : "";
	if (effort) record.effort = effort;

	const session = turn.sessionId ? truncateUtf8(turn.sessionId, MAX_TEXT_BYTES) : "";
	if (session) record.session = session;

	if (status >= 400 && turn.errorMessage) {
		const err = truncateUtf8(turn.errorMessage, MAX_ERR_BYTES);
		if (err) record.err = err;
	}

	return record;
}

export class MagpieUsageReporter {
	private readonly inFlight = new Set<Promise<void>>();
	private readonly stats: MagpieReporterStats = {
		accepted: 0,
		skipped: 0,
		failed: 0,
	};

	getStats(): Readonly<MagpieReporterStats> {
		return { ...this.stats };
	}

	/**
	 * Fire-and-forget post of a single turn's accounting metadata to local Magpie.
	 * Never throws and never blocks the conversation turn.
	 */
	enqueue(turn: MagpieTurnTelemetry, config: MagpieUsageConfig): void {
		const effective = resolveEffectiveMagpieConfig(config);
		if (!effective.enabled) return;

		const record = buildMagpieUsageRecord(turn);
		const endpoint = buildMagpieUsageEndpoint(effective.baseUrl);

		const task = this.postRecord(endpoint, record).finally(() => {
			this.inFlight.delete(task);
		});
		this.inFlight.add(task);
	}

	/**
	 * Waits briefly for pending localhost reports before process exit (e.g., `pi -p`).
	 */
	async flush(maxWaitMs = 1_500): Promise<void> {
		if (this.inFlight.size === 0) return;
		await Promise.race([
			Promise.allSettled([...this.inFlight]),
			new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, maxWaitMs);
				timer.unref?.();
			}),
		]);
	}

	private async postRecord(endpoint: string, record: MagpieUsageIngestRecord): Promise<void> {
		const payload = JSON.stringify([record]);
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			"Content-Length": String(Buffer.byteLength(payload, "utf8")),
			"User-Agent": "pi-agy-acp-ui",
		};
		const apiKey = process.env.AGY_MAGPIE_API_KEY?.trim();
		if (apiKey) {
			headers.Authorization = `Bearer ${apiKey}`;
		}

		try {
			// Use node:http / node:https instead of undici fetch() because undici injects
			// `Sec-Fetch-Mode: cors`, which Magpie treats as a browser-originated request.
			const res = await postJson(endpoint, payload, headers, DEFAULT_REPORT_TIMEOUT_MS);
			if (res.statusCode < 200 || res.statusCode >= 300) {
				this.stats.failed++;
				this.stats.lastReportedAt = Date.now();
				this.stats.lastOutcome = `HTTP ${res.statusCode}`;
				this.stats.lastError = res.body.slice(0, 300) || `HTTP ${res.statusCode}`;
				return;
			}

			let parsed: { accepted?: number; skipped?: number } | undefined;
			try {
				parsed = JSON.parse(res.body) as { accepted?: number; skipped?: number };
			} catch {
				// Non-JSON 2xx still counts as accepted.
			}

			const accepted = typeof parsed?.accepted === "number" ? parsed.accepted : 1;
			const skipped = typeof parsed?.skipped === "number" ? parsed.skipped : 0;
			this.stats.accepted += accepted;
			this.stats.skipped += skipped;
			this.stats.lastReportedAt = Date.now();
			this.stats.lastOutcome = accepted > 0 ? `accepted (${record.model})` : `skipped (${record.rid})`;
			this.stats.lastError = undefined;
		} catch (err) {
			this.stats.failed++;
			this.stats.lastReportedAt = Date.now();
			this.stats.lastOutcome = "unreachable";
			this.stats.lastError = err instanceof Error ? err.message : String(err);
		}
	}
}

function postJson(
	endpoint: string,
	payload: string,
	headers: Record<string, string>,
	timeoutMs: number,
): Promise<{ statusCode: number; body: string }> {
	return new Promise((resolve, reject) => {
		const url = new URL(endpoint);
		const transport = url.protocol === "https:" ? https : http;
		let settled = false;

		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			fn();
		};

		const req = transport.request(
			url,
			{
				method: "POST",
				headers,
			},
			(res) => {
				let body = "";
				res.setEncoding("utf8");
				res.on("data", (chunk: string) => {
					if (body.length < 16_384) body += chunk;
				});
				res.on("end", () => {
					finish(() => resolve({ statusCode: res.statusCode ?? 0, body }));
				});
				res.on("error", (err) => {
					finish(() => reject(err));
				});
			},
		);

		const timer = setTimeout(() => {
			req.destroy(new Error(`Magpie usage post timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		timer.unref?.();

		req.on("error", (err) => {
			finish(() => reject(err));
		});

		req.end(payload);
	});
}

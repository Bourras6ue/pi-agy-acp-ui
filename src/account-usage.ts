import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAgyChildEnv } from "./child-env.js";

const DEFAULT_CLI_QUERY_TIMEOUT_MS = 30_000;

export interface AgyTierInfo {
	name?: string;
	id?: string;
	upgradeUri?: string;
}

export interface AgyAccountInfo {
	email?: string;
	authMethod?: string;
	quotaProject?: string;
	tierName?: string;
	tierId?: string;
	source?: "live-cli" | "cli-log" | "auth-state" | "env";
	checkedAt?: number;
}

export interface AgyQuotaBucket {
	id?: string;
	name: string;
	window?: string;
	remainingFraction?: number;
	remainingPercent: number;
	resetTime?: string;
	description?: string;
}

export interface AgyQuotaGroup {
	name: string;
	description?: string;
	buckets: AgyQuotaBucket[];
}

export interface AgyUsageReport {
	account: AgyAccountInfo;
	groups: AgyQuotaGroup[];
	rawResponse?: string;
	checkedAt: number;
}

export interface AgyCreditsReport {
	account: AgyAccountInfo;
	remainingCredits?: number;
	rawResponse?: string;
	checkedAt: number;
}

interface ParsedLogAuth {
	email?: string;
	authMethod?: string;
	quotaProject?: string;
}

/**
 * Parses non-secret authentication summary lines emitted by the official `agy` CLI log.
 * Never reads keyrings, credential stores, or OAuth tokens.
 */
export function parseAuthFromLogText(logText: string): ParsedLogAuth {
	let email: string | undefined;
	let authMethod: string | undefined;
	let quotaProject: string | undefined;

	const applyRegex = /applyAuthResult:\s*email=([^,\r\n]*),\s*authMethod=([^,\r\n]*),\s*quotaProject=([^\r\n]*)/g;
	for (const match of logText.matchAll(applyRegex)) {
		const e = match[1]?.trim();
		const m = match[2]?.trim();
		const p = match[3]?.trim();
		if (e) email = e;
		if (m) authMethod = m;
		if (p) quotaProject = p;
	}

	if (!email) {
		const oauthRegex = /OAuth:\s*authenticated successfully as\s+([^\s,\r\n]+)/g;
		for (const match of logText.matchAll(oauthRegex)) {
			const e = match[1]?.trim();
			if (e) email = e;
		}
	}

	return { email, authMethod, quotaProject };
}

function resolveAgyCliDir(): string {
	return path.join(os.homedir(), ".gemini", "antigravity-cli");
}

function readAcpAuthMethodHint(): string | undefined {
	try {
		const file = path.join(resolveAgyCliDir(), "cache", "acp-auth-state.json");
		const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { methodId?: unknown };
		return typeof parsed.methodId === "string" && parsed.methodId.trim() ? parsed.methodId.trim() : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Fast, non-blocking local snapshot of the most recent signed-in account logged by official `agy`.
 * Used for instant display in `/agy status`; `/agy account` and `/agy usage` perform live queries.
 */
export function readLocalCliAccountSnapshot(tierHint?: AgyTierInfo): AgyAccountInfo {
	const baseTier: Pick<AgyAccountInfo, "tierName" | "tierId"> = {
		tierName: tierHint?.name,
		tierId: tierHint?.id,
	};

	const logDir = path.join(resolveAgyCliDir(), "log");
	try {
		const entries = fs
			.readdirSync(logDir)
			.filter((name) => /^(?:cli|acp-server)-.*\.log$/i.test(name))
			.map((name) => {
				const full = path.join(logDir, name);
				try {
					const stat = fs.statSync(full);
					return { full, mtimeMs: stat.mtimeMs };
				} catch {
					return undefined;
				}
			})
			.filter((item): item is { full: string; mtimeMs: number } => Boolean(item))
			.sort((a, b) => b.mtimeMs - a.mtimeMs)
			.slice(0, 5);

		for (const entry of entries) {
			try {
				const text = fs.readFileSync(entry.full, "utf8");
				const parsed = parseAuthFromLogText(text);
				if (parsed.email || parsed.authMethod) {
					return {
						...baseTier,
						...parsed,
						source: "cli-log",
						checkedAt: entry.mtimeMs,
					};
				}
			} catch {
				// Skip unreadable/locked log file.
			}
		}
	} catch {
		// Log directory missing or unreadable.
	}

	const methodHint = readAcpAuthMethodHint();
	if (methodHint) {
		return {
			...baseTier,
			authMethod: methodHint,
			source: "auth-state",
		};
	}

	if (process.env.GEMINI_API_KEY?.trim()) {
		return {
			...baseTier,
			authMethod: "gemini-api-key",
			source: "env",
		};
	}

	return baseTier;
}

function killProcessTree(pid: number | undefined): void {
	if (!pid) return;
	try {
		if (process.platform === "win32") {
			const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true,
			});
			killer.unref();
		} else {
			process.kill(pid, "SIGKILL");
		}
	} catch {
		// Ignore already exited processes.
	}
}

interface CliRunResult {
	code: number | null;
	stdout: string;
	stderr: string;
	logText: string;
}

async function runOfficialAgyWithTempLog(
	agyBinary: string,
	args: string[],
	cwd: string,
	timeoutMs = DEFAULT_CLI_QUERY_TIMEOUT_MS,
	signal?: AbortSignal,
): Promise<CliRunResult> {
	const tmpLog = path.join(
		os.tmpdir(),
		`pi-agy-cli-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.log`,
	);

	try {
		const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
			if (signal?.aborted) {
				const err = new Error("Request aborted");
				err.name = "AbortError";
				reject(err);
				return;
			}

			const child = spawn(agyBinary, ["--log-file", tmpLog, ...args], {
				cwd,
				env: buildAgyChildEnv(process.env),
				stdio: ["ignore", "pipe", "pipe"],
				shell: false,
				windowsHide: true,
			});

			let stdout = "";
			let stderr = "";
			let settled = false;

			const finish = (fn: () => void) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				fn();
			};

			const onAbort = () => {
				killProcessTree(child.pid);
				const err = new Error("Request aborted");
				err.name = "AbortError";
				finish(() => reject(err));
			};
			signal?.addEventListener("abort", onAbort, { once: true });

			const timer = setTimeout(() => {
				killProcessTree(child.pid);
				finish(() => reject(new Error(`agy ${args.join(" ")} timed out after ${timeoutMs}ms`)));
			}, timeoutMs);
			timer.unref?.();

			child.stdout.setEncoding("utf8");
			child.stdout.on("data", (chunk: string) => {
				stdout += chunk;
			});

			child.stderr.setEncoding("utf8");
			child.stderr.on("data", (chunk: string) => {
				stderr += chunk;
			});

			child.once("error", (err) => {
				finish(() => reject(new Error(`Failed to spawn agy: ${err.message}`)));
			});

			child.once("exit", (code) => {
				finish(() => resolve({ code, stdout, stderr }));
			});
		});

		let logText = "";
		try {
			logText = fs.readFileSync(tmpLog, "utf8");
		} catch {
			// Log file may not be created if CLI failed before logging initialized.
		}

		return { ...result, logText };
	} finally {
		try {
			fs.rmSync(tmpLog, { force: true });
		} catch {
			// Ignore temp log cleanup errors.
		}
	}
}

function extractJsonObject(raw: string): Record<string, unknown> | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	try {
		const parsed = JSON.parse(trimmed);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		// Fall through to line-by-line JSON scan in case CLI printed a warning before JSON.
	}

	const lines = trimmed.split(/\r?\n/);
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]?.trim();
		if (!line || !line.startsWith("{")) continue;
		try {
			const parsed = JSON.parse(line);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>;
			}
		} catch {
			// Keep scanning.
		}
	}
	return undefined;
}

function parseTabUsageFallback(text: string): AgyQuotaGroup[] {
	const byGroup = new Map<string, AgyQuotaGroup>();
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const cols = line.split("\t");
		if (cols.length < 3) continue;
		const groupName = cols[0]!.trim();
		const bucketName = cols[1]!.trim();
		const pctStr = cols[2]!.trim().replace(/%$/u, "");
		const pct = Number(pctStr);
		if (!Number.isFinite(pct)) continue;
		const resetTime = cols[3]?.trim() || undefined;

		let group = byGroup.get(groupName);
		if (!group) {
			group = { name: groupName, buckets: [] };
			byGroup.set(groupName, group);
		}
		const lower = bucketName.toLowerCase();
		group.buckets.push({
			name: bucketName,
			window: lower.includes("5") || lower.includes("five") ? "5h" : lower.includes("week") ? "weekly" : undefined,
			remainingPercent: Math.max(0, Math.min(100, pct)),
			resetTime,
		});
	}
	return [...byGroup.values()];
}

function parseUsageEnvelope(envelope: Record<string, unknown>): { groups: AgyQuotaGroup[]; rawResponse?: string } {
	const rawResponse = typeof envelope.response === "string" ? envelope.response : undefined;
	const command = envelope.command as Record<string, unknown> | undefined;
	const data = command?.data as Record<string, unknown> | undefined;
	const rawGroups = Array.isArray(data?.groups) ? data.groups : [];

	const groups: AgyQuotaGroup[] = [];
	for (const item of rawGroups) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		const name = typeof rec.name === "string" ? rec.name.trim() : "";
		if (!name) continue;
		const description = typeof rec.description === "string" ? rec.description.trim() : undefined;
		const rawBuckets = Array.isArray(rec.buckets) ? rec.buckets : [];
		const buckets: AgyQuotaBucket[] = [];

		for (const b of rawBuckets) {
			if (!b || typeof b !== "object") continue;
			const brec = b as Record<string, unknown>;
			const bName = typeof brec.name === "string" ? brec.name.trim() : "Quota";
			const fraction = typeof brec.remaining_fraction === "number" && Number.isFinite(brec.remaining_fraction)
				? Math.max(0, Math.min(1, brec.remaining_fraction))
				: undefined;
			const remainingPercent = fraction !== undefined ? Math.round(fraction * 1000) / 10 : 0;
			buckets.push({
				id: typeof brec.id === "string" ? brec.id : undefined,
				name: bName,
				window: typeof brec.window === "string" ? brec.window : undefined,
				remainingFraction: fraction,
				remainingPercent,
				resetTime: typeof brec.reset_time === "string" ? brec.reset_time : undefined,
				description: typeof brec.description === "string" ? brec.description : undefined,
			});
		}

		if (buckets.length > 0) {
			groups.push({ name, description, buckets });
		}
	}

	if (groups.length === 0 && rawResponse) {
		return { groups: parseTabUsageFallback(rawResponse), rawResponse };
	}

	return { groups, rawResponse };
}

function buildLiveAccountInfo(logText: string, tierHint?: AgyTierInfo): AgyAccountInfo {
	const parsed = parseAuthFromLogText(logText);
	const methodHint = parsed.authMethod ?? readAcpAuthMethodHint();
	const account: AgyAccountInfo = {
		email: parsed.email,
		authMethod: methodHint ?? (process.env.GEMINI_API_KEY?.trim() ? "gemini-api-key" : undefined),
		quotaProject: parsed.quotaProject,
		tierName: tierHint?.name,
		tierId: tierHint?.id,
		source: parsed.email || parsed.authMethod ? "live-cli" : methodHint ? "auth-state" : undefined,
		checkedAt: Date.now(),
	};
	return account;
}

/**
 * Runs unmodified official `agy --log-file <tmp> usage --json` to query live quota
 * and the exact signed-in account for this CLI runtime.
 */
export async function queryAgyUsageAndAccount(
	agyBinary: string,
	cwd: string,
	tierHint?: AgyTierInfo,
	signal?: AbortSignal,
): Promise<AgyUsageReport> {
	const res = await runOfficialAgyWithTempLog(agyBinary, ["usage", "--json"], cwd, DEFAULT_CLI_QUERY_TIMEOUT_MS, signal);
	const envelope = extractJsonObject(res.stdout);

	if (res.code !== 0) {
		const errText =
			(typeof envelope?.error === "string" && envelope.error.trim()) ||
			res.stderr.trim() ||
			res.stdout.trim() ||
			`agy usage exited with code ${res.code}`;
		throw new Error(errText);
	}

	if (envelope && typeof envelope.status === "string" && envelope.status.toUpperCase() !== "SUCCESS") {
		const errText = (typeof envelope.error === "string" && envelope.error.trim()) || `agy usage status: ${envelope.status}`;
		throw new Error(errText);
	}

	const { groups, rawResponse } = envelope
		? parseUsageEnvelope(envelope)
		: { groups: parseTabUsageFallback(res.stdout), rawResponse: res.stdout.trim() };

	return {
		account: buildLiveAccountInfo(res.logText, tierHint),
		groups,
		rawResponse,
		checkedAt: Date.now(),
	};
}

/**
 * Runs unmodified official `agy --log-file <tmp> --output-format json -p /credits`.
 */
export async function queryAgyCredits(
	agyBinary: string,
	cwd: string,
	tierHint?: AgyTierInfo,
	signal?: AbortSignal,
): Promise<AgyCreditsReport> {
	const res = await runOfficialAgyWithTempLog(
		agyBinary,
		["--output-format", "json", "-p", "/credits"],
		cwd,
		DEFAULT_CLI_QUERY_TIMEOUT_MS,
		signal,
	);
	const envelope = extractJsonObject(res.stdout);

	if (res.code !== 0) {
		const errText =
			(typeof envelope?.error === "string" && envelope.error.trim()) ||
			res.stderr.trim() ||
			res.stdout.trim() ||
			`agy /credits exited with code ${res.code}`;
		throw new Error(errText);
	}

	const command = envelope?.command as Record<string, unknown> | undefined;
	const data = command?.data as Record<string, unknown> | undefined;
	const remainingCredits = typeof data?.remaining_credits === "number" ? data.remaining_credits : undefined;

	return {
		account: buildLiveAccountInfo(res.logText, tierHint),
		remainingCredits,
		rawResponse: typeof envelope?.response === "string" ? envelope.response.trim() : res.stdout.trim(),
		checkedAt: Date.now(),
	};
}

export function formatAccountSummary(account: AgyAccountInfo | undefined): string {
	if (!account) return "unknown (run /agy account or /agy usage)";
	const identity = account.email || (account.authMethod === "gemini-api-key" ? "Gemini API key" : undefined);
	const tags: string[] = [];
	if (account.authMethod) tags.push(account.authMethod);
	if (account.tierName) tags.push(account.tierName);
	if (account.quotaProject) tags.push(`project: ${account.quotaProject}`);

	if (identity && tags.length > 0) return `${identity} (${tags.join(" · ")})`;
	if (identity) return identity;
	if (tags.length > 0) return `${tags.join(" · ")} (run /agy account for live email)`;
	return "unknown (run /agy account or /agy usage)";
}

function renderProgressBar(percent: number, width = 10): string {
	const clamped = Math.max(0, Math.min(100, percent));
	const filled = Math.round((clamped / 100) * width);
	return `[${"█".repeat(filled)}${"░".repeat(width - filled)}]`;
}

function formatResetInfo(resetTime: string | undefined, nowMs: number): string {
	if (!resetTime) return "";
	const date = new Date(resetTime);
	const ts = date.getTime();
	if (!Number.isFinite(ts) || ts <= 0 || date.getUTCFullYear() < 2000) {
		return "full / not started";
	}

	const diffMs = ts - nowMs;
	const pad2 = (n: number) => String(n).padStart(2, "0");
	const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
	const nowDate = new Date(nowMs);
	const sameDay =
		date.getFullYear() === nowDate.getFullYear() &&
		date.getMonth() === nowDate.getMonth() &&
		date.getDate() === nowDate.getDate();
	const localClock = sameDay ? hhmm : `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hhmm}`;

	if (diffMs <= 0) {
		return `refreshes soon · ${localClock}`;
	}

	const totalMin = Math.ceil(diffMs / 60_000);
	const days = Math.floor(totalMin / (60 * 24));
	const hours = Math.floor((totalMin % (60 * 24)) / 60);
	const mins = totalMin % 60;

	const parts: string[] = [];
	if (days > 0) parts.push(`${days}d`);
	if (hours > 0) parts.push(`${hours}h`);
	if (days === 0 && mins > 0) parts.push(`${mins}m`);
	const rel = parts.length > 0 ? parts.join(" ") : "<1m";

	return `resets in ${rel} · ${localClock}`;
}

function bucketLabel(bucket: AgyQuotaBucket): string {
	if (bucket.window === "5h") return "5h limit";
	if (bucket.window === "weekly") return "Weekly limit";
	return bucket.name.replace(/\s+Remaining$/i, "");
}

function sortBuckets(buckets: readonly AgyQuotaBucket[]): AgyQuotaBucket[] {
	const rank = (b: AgyQuotaBucket) => (b.window === "5h" ? 0 : b.window === "weekly" ? 1 : 2);
	return [...buckets].sort((a, b) => rank(a) - rank(b));
}

export function formatUsageReport(report: AgyUsageReport): string {
	const lines: string[] = [
		"Antigravity Account & Quota",
		`Account: ${formatAccountSummary(report.account)}`,
	];

	if (report.groups.length === 0) {
		lines.push("", report.rawResponse || "No quota buckets returned.");
		return lines.join("\n");
	}

	for (const group of report.groups) {
		lines.push("", group.name);
		for (const bucket of sortBuckets(group.buckets)) {
			const label = `${bucketLabel(bucket)}:`.padEnd(13, " ");
			const bar = renderProgressBar(bucket.remainingPercent);
			const pct = `${bucket.remainingPercent.toFixed(1).replace(/\.0$/u, "")}%`.padStart(5, " ");
			const reset = formatResetInfo(bucket.resetTime, report.checkedAt);
			lines.push(`  ${label} ${bar} ${pct} remaining${reset ? `  (${reset})` : ""}`);
		}
	}

	return lines.join("\n");
}

export function formatAccountReport(report: AgyUsageReport): string {
	const { account } = report;
	const lines: string[] = [
		"Antigravity CLI Account (Live)",
		`Email: ${account.email ?? "(not reported / non-OAuth)"}`,
		`Auth method: ${account.authMethod ?? "unknown"}`,
	];
	if (account.tierName || account.tierId) {
		const tierText =
			account.tierName && account.tierId
				? `${account.tierName} (${account.tierId})`
				: account.tierName ?? account.tierId!;
		lines.push(`Tier: ${tierText}`);
	}
	if (account.quotaProject) {
		lines.push(`Quota project: ${account.quotaProject}`);
	}

	if (report.groups.length > 0) {
		const summary = report.groups.map((g) => {
			const parts = sortBuckets(g.buckets).map((b) => {
				const tag = b.window ?? bucketLabel(b);
				return `${tag} ${b.remainingPercent.toFixed(0)}%`;
			});
			return `${g.name}: ${parts.join(" / ")}`;
		});
		lines.push(`Quota: ${summary.join(" | ")}`);
	}

	return lines.join("\n");
}

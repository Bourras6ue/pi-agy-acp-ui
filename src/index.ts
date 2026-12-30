import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	createAssistantMessageEventStream,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type ImageContent,
	type Message,
	type Model,
	type Provider,
	type RefreshModelsContext,
	type SimpleStreamOptions,
	type StopReason,
	type TextContent,
	type ThinkingLevel,
	type ThinkingLevelMap,
	type ToolCall,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	formatAccountReport,
	formatAccountSummary,
	formatUsageReport,
	queryAgyCredits,
	queryAgyUsageAndAccount,
	readLocalCliAccountSnapshot,
	type AgyAccountInfo,
	type AgyTierInfo,
} from "./account-usage.js";
import { buildAgyChildEnv } from "./child-env.js";
import {
	buildMagpieUsageEndpoint,
	DEFAULT_MAGPIE_URL,
	MagpieUsageReporter,
	normalizeMagpieBaseUrl,
	resolveEffectiveMagpieConfig,
} from "./magpie-usage.js";
import { costsEqual, resolveModelCost } from "./pricing.js";
import { buildTurnUsage, emptyUsage, type TurnUsageSplitPolicy } from "./usage.js";
import { MirrorToolActivator, registerMirrorTools } from "./mirror-tools.js";
import { PlanWidgetController } from "./plan-widget.js";
import {
	isDefaultEffortSetting,
	resolveDesiredEffort,
	type DefaultEffortSetting,
	type Effort,
} from "./effort.js";
import {
	PaseoMcpBridge,
	type AcpHttpMcpServerConfig,
} from "./paseo-mcp-bridge.js";
import {
	buildSessionNewMeta,
	extractAllowedSystemPromptDetailed,
	supportsSystemPromptAppend,
	type HostPromptSource,
} from "./system-prompt.js";
import {
	ActiveTurnBridge,
	detectExecutorError,
	hasTrailingNewUserMessage,
	MirrorToolRegistry,
} from "./tool-bridge.js";

const PROVIDER_ID = "agy";
const API_ID = "agy-acp-ui";
const EXTENSION_VERSION = "0.4.0";
const ACP_PROTOCOL_VERSION = 1;
const DEFAULT_INIT_TIMEOUT_MS = 30_000;
const DEFAULT_OP_TIMEOUT_MS = 60_000;
const DEFAULT_IDLE_EVICT_MS = 30 * 60_000;
const MAX_WARM_SESSIONS = 4;

type AgyMode = "yolo" | "accept-edits" | "default" | "plan";
type ToolActivityMode = "native" | "compact" | "full" | "off";

interface AgyUiConfig {
	mode: AgyMode;
	defaultEffort: DefaultEffortSetting;
	toolActivity: ToolActivityMode;
	systemPromptForward: boolean;
	paseoMcp: boolean;
	magpieUsage: boolean;
	magpieUrl: string;
}

interface PersistedSessionRecord {
	acpSessionId: string;
	cwd: string;
	modelId: string;
	syncedCount: number;
	syncedFingerprint: string;
	updatedAt: number;
}

interface AcpSelectOption {
	value: string;
	name: string;
	description?: string;
}

interface AcpConfigOption {
	id: string;
	name: string;
	category?: string | null;
	type: string;
	currentValue: unknown;
	options?: Array<AcpSelectOption | { group: string; name: string; options: AcpSelectOption[] }>;
}

interface AcpAvailableModel {
	modelId: string;
	name: string;
}

interface AcpSessionState {
	sessionId: string;
	models?: { currentModelId?: string; availableModels?: AcpAvailableModel[] };
	modes?: { currentModeId?: string; availableModes?: Array<{ id: string; name: string }> };
	configOptions?: AcpConfigOption[];
	_meta?: {
		antigravity?: {
			tier?: AgyTierInfo;
		};
	};
}

interface JsonRpcMessage {
	jsonrpc?: string;
	id?: number | string | null;
	method?: string;
	params?: unknown;
	result?: unknown;
	error?: { code?: number; message?: string; data?: unknown };
}

type AcpContentBlock =
	| { type: "text"; text: string }
	| { type: "image"; mimeType: string; data: string };

function resolvePiAgentDir(): string {
	const custom = process.env.PI_CODING_AGENT_DIR?.trim();
	if (custom) {
		return custom === "~" || custom.startsWith("~/")
			? path.join(os.homedir(), custom.slice(1))
			: custom;
	}
	return path.join(os.homedir(), ".pi", "agent");
}

function resolveStateDir(): string {
	const dir = path.join(resolvePiAgentDir(), "agy-acp-ui");
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

function resolveUtilityCwd(): string {
	const dir = path.join(resolveStateDir(), "utility-cwd");
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

function resolveConfigPath(): string {
	return path.join(resolveStateDir(), "config.json");
}

function resolveSessionsPath(): string {
	return path.join(resolveStateDir(), "sessions.json");
}

function resolveAccountTierCachePath(): string {
	return path.join(resolveStateDir(), "account-tiers.json");
}

interface PersistedTierRecord {
	tierName?: string;
	tierId?: string;
	updatedAt: number;
}

function loadTierCache(): Record<string, PersistedTierRecord> {
	try {
		const raw = JSON.parse(fs.readFileSync(resolveAccountTierCachePath(), "utf8"));
		if (raw && typeof raw === "object" && !Array.isArray(raw)) {
			return raw as Record<string, PersistedTierRecord>;
		}
	} catch {
		// Missing or invalid file starts empty.
	}
	return {};
}

function saveTierForEmail(email: string, tier: AgyTierInfo): void {
	const key = email.trim().toLowerCase();
	if (!key || (!tier.name && !tier.id)) return;
	try {
		const all = loadTierCache();
		all[key] = { tierName: tier.name, tierId: tier.id, updatedAt: Date.now() };
		const file = resolveAccountTierCachePath();
		const tmp = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, "utf8");
		fs.renameSync(tmp, file);
	} catch {
		// Non-fatal metadata cache write error.
	}
}

function lookupCachedTierForEmail(email: string | undefined): AgyTierInfo | undefined {
	const key = email?.trim().toLowerCase();
	if (!key) return undefined;
	const rec = loadTierCache()[key];
	if (!rec || (!rec.tierName && !rec.tierId)) return undefined;
	return { name: rec.tierName, id: rec.tierId };
}

function isAgyMode(value: unknown): value is AgyMode {
	return value === "yolo" || value === "accept-edits" || value === "default" || value === "plan";
}

function isToolActivityMode(value: unknown): value is ToolActivityMode {
	return value === "native" || value === "compact" || value === "full" || value === "off";
}

function loadConfig(): AgyUiConfig {
	try {
		const raw = JSON.parse(fs.readFileSync(resolveConfigPath(), "utf8")) as Partial<AgyUiConfig>;
		return {
			mode: isAgyMode(raw.mode) ? raw.mode : "yolo",
			defaultEffort: isDefaultEffortSetting(raw.defaultEffort) ? raw.defaultEffort : "auto",
			toolActivity: isToolActivityMode(raw.toolActivity) ? raw.toolActivity : "native",
			systemPromptForward: typeof raw.systemPromptForward === "boolean" ? raw.systemPromptForward : true,
			paseoMcp: typeof raw.paseoMcp === "boolean" ? raw.paseoMcp : true,
			magpieUsage: typeof raw.magpieUsage === "boolean" ? raw.magpieUsage : true,
			magpieUrl: normalizeMagpieBaseUrl(raw.magpieUrl),
		};
	} catch {
		return {
			mode: "yolo",
			defaultEffort: "auto",
			toolActivity: "native",
			systemPromptForward: true,
			paseoMcp: true,
			magpieUsage: true,
			magpieUrl: DEFAULT_MAGPIE_URL,
		};
	}
}

function saveConfig(config: AgyUiConfig): void {
	const file = resolveConfigPath();
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, "utf8");
	fs.renameSync(tmp, file);
}

function loadSavedSessions(): Record<string, PersistedSessionRecord> {
	try {
		const raw = JSON.parse(fs.readFileSync(resolveSessionsPath(), "utf8"));
		if (raw && typeof raw === "object" && !Array.isArray(raw)) {
			return raw as Record<string, PersistedSessionRecord>;
		}
	} catch {
		// Missing or invalid file starts empty.
	}
	return {};
}

function isTransientRenameError(err: unknown): boolean {
	const code = (err as NodeJS.ErrnoException | undefined)?.code;
	return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

function upsertSavedSession(piSessionId: string, record: PersistedSessionRecord): void {
	const file = resolveSessionsPath();
	const maxAttempts = 5;
	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		const merged = loadSavedSessions();
		merged[piSessionId] = record;
		const entries = Object.entries(merged)
			.sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0))
			.slice(0, 64);
		const pruned = Object.fromEntries(entries);
		const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
		try {
			fs.writeFileSync(tmp, `${JSON.stringify(pruned, null, 2)}\n`, "utf8");
			fs.renameSync(tmp, file);
			return;
		} catch (err) {
			try {
				if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
			} catch {
				// Ignore temp cleanup failure.
			}
			if (!isTransientRenameError(err) || attempt === maxAttempts - 1) throw err;
			// Brief synchronous backoff for Windows rename contention between concurrent Orca workers.
			const waitUntil = Date.now() + 20 * (attempt + 1);
			while (Date.now() < waitUntil) {
				// Spin briefly only on rare Windows EPERM/EBUSY rename collision.
			}
		}
	}
}

function resolveAgyBinary(): string | undefined {
	const envPath = process.env.AGY_PATH?.trim();
	if (envPath && fs.existsSync(envPath)) return envPath;

	const candidates: string[] = [];
	const names = process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy.bat"] : ["agy"];

	if (process.platform === "win32") {
		const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
		candidates.push(
			path.join(localAppData, "agy", "bin", "agy.exe"),
			path.join(localAppData, "Programs", "Antigravity", "bin", "agy.exe"),
		);
	} else {
		candidates.push(
			path.join(os.homedir(), ".local", "bin", "agy"),
			"/opt/homebrew/bin/agy",
			"/usr/local/bin/agy",
		);
	}

	for (const dir of (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter)) {
		if (!dir) continue;
		for (const name of names) candidates.push(path.join(dir, name));
	}

	for (const candidate of candidates) {
		try {
			if (fs.statSync(candidate).isFile()) return candidate;
		} catch {
			// Ignore missing candidates.
		}
	}
	return undefined;
}

function removeAgyCliConversation(sessionId: string): void {
	if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(sessionId)) return;
	const convDir = path.join(os.homedir(), ".gemini", "antigravity-cli", "conversations");
	for (const suffix of [".db", ".db-shm", ".db-wal", ".meta"]) {
		try {
			fs.rmSync(path.join(convDir, `${sessionId}${suffix}`), { force: true });
		} catch {
			// Best effort cleanup for empty discovery sessions.
		}
	}
}

function buildModel(
	id: string,
	name: string,
	variants?: Partial<Record<Effort, string>>,
): Model<typeof API_ID> {
	const hasVariants = variants && Object.keys(variants).length > 0;
	const thinkingLevelMap: ThinkingLevelMap | undefined = hasVariants
		? {
				off: null,
				minimal: null,
				low: variants.low ?? null,
				medium: variants.medium ?? null,
				high: variants.high ?? null,
				xhigh: variants.xhigh ?? null,
				max: variants.max ?? null,
			}
		: undefined;
	const isClaude = id.startsWith("claude-");
	return {
		id,
		name,
		api: API_ID,
		provider: PROVIDER_ID,
		baseUrl: "",
		reasoning: Boolean(hasVariants),
		...(thinkingLevelMap ? { thinkingLevelMap } : {}),
		input: ["text", "image"],
		cost: resolveModelCost(id),
		contextWindow: isClaude ? 1_000_000 : 1_048_576,
		maxTokens: 65_536,
	};
}

const FALLBACK_MODELS: readonly Model<typeof API_ID>[] = [
	buildModel("gemini-4-neon", "Gemini 4 Neon", { low: "low", medium: "medium", high: "high", xhigh: "xhigh" }),
	buildModel("gemini-4-carbon", "Gemini 4 Carbon", { low: "low", medium: "medium", high: "high" }),
	buildModel("gemini-4-hydrogen", "Gemini 4 Hydrogen", { low: "low", medium: "medium", high: "high", xhigh: "xhigh" }),
	buildModel("claude-opus-5-5", "Claude Opus 5.5", { low: "low", medium: "medium", high: "high" }),
	buildModel("claude-sonnet-5-5", "Claude Sonnet 5.5", { low: "low", medium: "medium", high: "high" }),
	buildModel("gemini-pro-orchestrator-neon", "Orchestrator (Neon)"),
	buildModel("gemini-pro-orchestrator", "Orchestrator (Carbon)"),
	buildModel("gemini-pro-orchestrator-argon", "Orchestrator (Argon)"),
];

function parseEffortVariant(item: AcpAvailableModel): { baseId: string; baseName: string; effort: Effort } | undefined {
	const id = item.modelId.trim();
	const idMatch = /^(.*)-(low|medium|high|xhigh|max)$/u.exec(id);
	if (!idMatch?.[1] || !idMatch[2]) return undefined;
	const effort = idMatch[2] as Effort;
	const nameMatch = /^(.+?)\s*\((low|medium|high|xhigh|extra|max)\)$/iu.exec(item.name.trim());
	const baseName = nameMatch?.[1]?.trim() || idMatch[1];
	return { baseId: idMatch[1], baseName, effort };
}

function selectorOptions(option: AcpConfigOption | undefined): AcpSelectOption[] {
	if (!option?.options) return [];
	return option.options.flatMap((entry) => ("options" in entry ? entry.options : [entry]));
}

function findSelector(state: AcpSessionState, category: "model" | "mode" | "thought_level"): AcpConfigOption | undefined {
	return state.configOptions?.find(
		(opt) =>
			opt.type === "select" &&
			(opt.category === category ||
				opt.id === category ||
				(category === "thought_level" && opt.id === "thinking_level")),
	);
}

/**
 * Project ACP session models into Pi models.
 * Uses `models.availableModels` as the exact source of truth for which effort tiers
 * each model family (Gemini, Claude, Orchestrator, etc.) actually supports.
 */
function projectAcpModels(state: AcpSessionState): Model<typeof API_ID>[] {
	const available = state.models?.availableModels ?? [];
	const selectorNames = new Map<string, string>();
	for (const opt of selectorOptions(findSelector(state, "model"))) {
		selectorNames.set(opt.value.trim(), opt.name.trim());
	}

	if (available.length === 0) {
		const fromSelector = selectorOptions(findSelector(state, "model"));
		const levels = selectorOptions(findSelector(state, "thought_level")).map((o) => o.value as Effort);
		return fromSelector.map((opt) => {
			const variants: Partial<Record<Effort, string>> = {};
			for (const level of levels) {
				if (level === "low" || level === "medium" || level === "high" || level === "xhigh" || level === "max") {
					variants[level] = level;
				}
			}
			return buildModel(opt.value.trim(), opt.name.trim() || opt.value.trim(), Object.keys(variants).length ? variants : undefined);
		});
	}

	const groups = new Map<string, { name: string; variants: Partial<Record<Effort, string>> }>();
	const order: Array<{ kind: "group"; baseId: string } | { kind: "fixed"; id: string; name: string }> = [];
	const seenGroup = new Set<string>();
	const seenFixed = new Set<string>();

	for (const item of available) {
		const id = item.modelId.trim();
		if (!id) continue;
		const parsed = parseEffortVariant(item);
		if (parsed) {
			let group = groups.get(parsed.baseId);
			if (!group) {
				group = { name: selectorNames.get(parsed.baseId) || parsed.baseName, variants: {} };
				groups.set(parsed.baseId, group);
			}
			group.variants[parsed.effort] = parsed.effort;
			if (!seenGroup.has(parsed.baseId)) {
				seenGroup.add(parsed.baseId);
				order.push({ kind: "group", baseId: parsed.baseId });
			}
		} else if (!seenFixed.has(id)) {
			seenFixed.add(id);
			order.push({ kind: "fixed", id, name: selectorNames.get(id) || item.name.trim() || id });
		}
	}

	return order.map((entry) => {
		if (entry.kind === "fixed") return buildModel(entry.id, entry.name);
		const group = groups.get(entry.baseId)!;
		return buildModel(entry.baseId, group.name, group.variants);
	});
}

function restorePersistedModels(stored: readonly unknown[]): Model<typeof API_ID>[] {
	const result: Model<typeof API_ID>[] = [];
	const seen = new Set<string>();
	for (const raw of stored) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as Partial<Model<typeof API_ID>>;
		if (entry.provider !== PROVIDER_ID || entry.api !== API_ID) continue;
		const id = typeof entry.id === "string" ? entry.id.trim() : "";
		if (!id || seen.has(id)) continue;
		const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : id;
		if (entry.reasoning) {
			const variants: Partial<Record<Effort, string>> = {};
			for (const effort of ["low", "medium", "high", "xhigh", "max"] as const) {
				const value = entry.thinkingLevelMap?.[effort];
				if (typeof value === "string" && value.trim()) variants[effort] = value.trim();
			}
			result.push(buildModel(id, name, Object.keys(variants).length ? variants : undefined));
		} else {
			result.push(buildModel(id, name));
		}
		seen.add(id);
	}
	return result;
}

class PiStreamWriter {
	readonly stream: AssistantMessageEventStream;
	readonly message: AssistantMessage;
	private open?: { kind: "text" | "thinking"; index: number };
	private started = false;
	private ended = false;

	constructor(model: Model<typeof API_ID>) {
		this.stream = createAssistantMessageEventStream();
		this.message = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: emptyUsage(),
			stopReason: "pending",
			timestamp: Date.now(),
		};
	}

	get finished(): boolean {
		return this.ended;
	}

	start(): void {
		if (this.started || this.ended) return;
		this.started = true;
		this.stream.push({ type: "start", partial: this.message });
	}

	thinking(delta: string): void {
		if (!delta || this.ended) return;
		const index = this.ensureOpen("thinking");
		const block = this.message.content[index];
		if (block?.type === "thinking") {
			block.thinking += delta;
			this.stream.push({ type: "thinking_delta", contentIndex: index, delta, partial: this.message });
		}
	}

	text(delta: string): void {
		if (!delta || this.ended) return;
		const index = this.ensureOpen("text");
		const block = this.message.content[index];
		if (block?.type === "text") {
			block.text += delta;
			this.stream.push({ type: "text_delta", contentIndex: index, delta, partial: this.message });
		}
	}

	toolCall(call: ToolCall): void {
		if (this.ended) return;
		this.closeOpen();
		this.start();
		const index = this.message.content.length;
		this.message.content.push(call);
		this.stream.push({ type: "toolcall_start", contentIndex: index, partial: this.message });
		this.stream.push({
			type: "toolcall_delta",
			contentIndex: index,
			delta: JSON.stringify(call.arguments ?? {}),
			partial: this.message,
		});
		this.stream.push({ type: "toolcall_end", contentIndex: index, toolCall: call, partial: this.message });
	}

	done(reason: Extract<StopReason, "stop" | "length" | "toolUse">): void {
		if (this.ended) return;
		this.start();
		if (reason !== "toolUse" && this.message.content.length === 0) this.ensureOpen("text");
		this.closeOpen();
		this.ended = true;
		this.message.stopReason = reason;
		this.stream.push({ type: "done", reason, message: this.message });
		this.stream.end();
	}

	fail(error: unknown, aborted = false): void {
		if (this.ended) return;
		this.closeOpen();
		this.ended = true;
		this.message.stopReason = aborted ? "aborted" : "error";
		this.message.errorMessage = error instanceof Error ? error.message : String(error);
		this.stream.push({
			type: "error",
			reason: aborted ? "aborted" : "error",
			error: this.message,
		});
		this.stream.end();
	}

	private ensureOpen(kind: "text" | "thinking"): number {
		if (this.open?.kind === kind) return this.open.index;
		this.closeOpen();
		this.start();
		const index = this.message.content.length;
		if (kind === "text") {
			this.message.content.push({ type: "text", text: "" });
			this.stream.push({ type: "text_start", contentIndex: index, partial: this.message });
		} else {
			this.message.content.push({ type: "thinking", thinking: "" });
			this.stream.push({ type: "thinking_start", contentIndex: index, partial: this.message });
		}
		this.open = { kind, index };
		return index;
	}

	private closeOpen(): void {
		if (!this.open) return;
		const { kind, index } = this.open;
		this.open = undefined;
		const block = this.message.content[index];
		if (kind === "text" && block?.type === "text") {
			this.stream.push({ type: "text_end", contentIndex: index, content: block.text, partial: this.message });
		} else if (kind === "thinking" && block?.type === "thinking") {
			this.stream.push({ type: "thinking_end", contentIndex: index, content: block.thinking, partial: this.message });
		}
	}
}

interface AgyAcpHandlers {
	onSessionUpdate?: (sessionId: string, update: Record<string, unknown>) => void;
	onPermissionRequest?: (params: Record<string, unknown>) => Promise<unknown>;
	onElicitationRequest?: (params: Record<string, unknown>) => Promise<unknown>;
}

/**
 * Minimal, dependency-free ACP v1 JSON-RPC 2.0 client over stdio for unmodified `agy acp`.
 */
class AgyAcpClient {
	private child: ChildProcessWithoutNullStreams;
	private stdoutBuf = "";
	private stderrTail = "";
	private nextId = 1;
	private pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void; timer?: ReturnType<typeof setTimeout> }>();
	private closed = false;
	private exitPromise: Promise<void>;
	private handlers: AgyAcpHandlers = {};
	private agentVersion?: string;
	private supportsAppendSystemPrompt = false;

	constructor(agyBinary: string, cwd: string, options?: { dangerouslySkipPermissions?: boolean }) {
		const args = options?.dangerouslySkipPermissions ? ["acp", "--dangerously-skip-permissions"] : ["acp"];
		this.child = spawn(agyBinary, args, {
			cwd,
			env: buildAgyChildEnv(process.env),
			stdio: ["pipe", "pipe", "pipe"],
			shell: false,
			windowsHide: true,
		});

		this.exitPromise = new Promise<void>((resolve) => {
			this.child.once("exit", (code, sig) => {
				this.failAll(new Error(`agy acp exited (${sig ? `signal ${sig}` : `code ${code}`})${this.stderrTail ? `: ${this.stderrTail.trim()}` : ""}`));
				resolve();
			});
			this.child.once("error", (err) => {
				this.failAll(new Error(`Failed to spawn agy acp: ${err.message}`));
				resolve();
			});
		});

		this.child.stdout.setEncoding("utf8");
		this.child.stdout.on("data", (chunk: string) => this.handleStdout(chunk));

		this.child.stderr.setEncoding("utf8");
		this.child.stderr.on("data", (chunk: string) => {
			this.stderrTail = (this.stderrTail + chunk).slice(-4096);
		});
	}

	get alive(): boolean {
		return !this.closed && this.child.exitCode === null && !this.child.killed;
	}

	get version(): string | undefined {
		return this.agentVersion;
	}

	get canAppendSystemPrompt(): boolean {
		return this.supportsAppendSystemPrompt;
	}

	setHandlers(handlers: AgyAcpHandlers): void {
		this.handlers = handlers;
	}

	async initialize(signal?: AbortSignal): Promise<{ agentInfo?: { name?: string; version?: string }; agentCapabilities?: unknown }> {
		const result = (await this.request(
			"initialize",
			{
				protocolVersion: ACP_PROTOCOL_VERSION,
				clientCapabilities: {
					fs: { readTextFile: false, writeTextFile: false },
					terminal: false,
					elicitation: { form: {} },
				},
				clientInfo: {
					name: "pi-agy-acp-ui",
					title: "Pi Antigravity ACP UI",
					version: EXTENSION_VERSION,
				},
			},
			DEFAULT_INIT_TIMEOUT_MS,
			signal,
		)) as { agentInfo?: { name?: string; version?: string }; agentCapabilities?: unknown };
		this.agentVersion = result?.agentInfo?.version;
		this.supportsAppendSystemPrompt = supportsSystemPromptAppend(result);
		return result;
	}

	async newSession(
		cwd: string,
		signal?: AbortSignal,
		meta?: Record<string, unknown>,
		mcpServers: readonly AcpHttpMcpServerConfig[] = [],
	): Promise<AcpSessionState> {
		const params: Record<string, unknown> = { cwd, mcpServers };
		if (meta) params._meta = meta;
		return (await this.request("session/new", params, DEFAULT_OP_TIMEOUT_MS, signal)) as AcpSessionState;
	}

	async resumeSession(
		sessionId: string,
		cwd: string,
		signal?: AbortSignal,
		mcpServers: readonly AcpHttpMcpServerConfig[] = [],
	): Promise<AcpSessionState> {
		const res = (await this.request(
			"session/resume",
			{ sessionId, cwd, mcpServers },
			DEFAULT_OP_TIMEOUT_MS,
			signal,
		)) as Partial<AcpSessionState>;
		return { sessionId, ...res };
	}

	async loadSession(
		sessionId: string,
		cwd: string,
		signal?: AbortSignal,
		mcpServers: readonly AcpHttpMcpServerConfig[] = [],
	): Promise<AcpSessionState> {
		const res = (await this.request(
			"session/load",
			{ sessionId, cwd, mcpServers },
			DEFAULT_OP_TIMEOUT_MS,
			signal,
		)) as Partial<AcpSessionState>;
		return { sessionId, ...res };
	}

	async setConfigOption(
		sessionId: string,
		configId: string,
		value: string,
		signal?: AbortSignal,
	): Promise<{ configOptions?: AcpConfigOption[] }> {
		return (await this.request(
			"session/set_config_option",
			{ sessionId, configId, value },
			DEFAULT_OP_TIMEOUT_MS,
			signal,
		)) as { configOptions?: AcpConfigOption[] };
	}

	async prompt(
		sessionId: string,
		prompt: AcpContentBlock[],
		signal?: AbortSignal,
	): Promise<{ stopReason?: string; usage?: Record<string, number> }> {
		return (await this.request("session/prompt", { sessionId, prompt }, 0, signal)) as {
			stopReason?: string;
			usage?: Record<string, number>;
		};
	}

	cancel(sessionId: string): void {
		this.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.failAll(new Error("agy acp connection closed"));
		try {
			this.child.stdin.end();
		} catch {
			// Ignore already closed stdin.
		}
		if (this.child.exitCode === null) {
			this.killTree(false);
			await Promise.race([this.exitPromise, delay(1_200)]);
			if (this.child.exitCode === null) {
				this.killTree(true);
				await Promise.race([this.exitPromise, delay(1_200)]);
			}
		}
	}

	forceKillSync(): void {
		this.closed = true;
		if (this.child.exitCode === null) {
			this.killTree(true);
		}
	}

	private killTree(force: boolean): void {
		const pid = this.child.pid;
		if (!pid) return;
		try {
			if (process.platform === "win32") {
				const args = ["/PID", String(pid), "/T"];
				if (force) args.push("/F");
				spawn("taskkill", args, { stdio: "ignore", windowsHide: true });
			} else {
				process.kill(pid, force ? "SIGKILL" : "SIGTERM");
			}
		} catch {
			// Already exited.
		}
	}

	private send(payload: unknown): void {
		if (this.closed || this.child.exitCode !== null) return;
		try {
			this.child.stdin.write(`${JSON.stringify(payload)}\n`);
		} catch {
			// Process exiting.
		}
	}

	private request(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
		if (!this.alive) return Promise.reject(new Error("agy acp process is not running"));
		if (signal?.aborted) return Promise.reject(abortError());

		const id = this.nextId++;
		return new Promise<unknown>((resolve, reject) => {
			let settled = false;
			let onAbort: (() => void) | undefined;

			const cleanup = () => {
				const entry = this.pending.get(id);
				if (entry?.timer) clearTimeout(entry.timer);
				this.pending.delete(id);
				if (onAbort && signal) signal.removeEventListener("abort", onAbort);
			};

			const finishResolve = (val: unknown) => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(val);
			};

			const finishReject = (err: Error) => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(err);
			};

			let timer: ReturnType<typeof setTimeout> | undefined;
			if (timeoutMs > 0) {
				timer = setTimeout(() => {
					finishReject(new Error(`agy acp ${method} timed out after ${timeoutMs}ms`));
				}, timeoutMs);
				timer.unref?.();
			}

			this.pending.set(id, { resolve: finishResolve, reject: finishReject, timer });

			if (signal) {
				onAbort = () => {
					if (method === "session/prompt") {
						const sid = (params as { sessionId?: string })?.sessionId;
						if (sid) this.cancel(sid);
						const grace = setTimeout(() => {
							void this.close().finally(() => finishReject(abortError()));
						}, 1_500);
						grace.unref?.();
					} else {
						finishReject(abortError());
					}
				};
				signal.addEventListener("abort", onAbort, { once: true });
			}

			this.send({ jsonrpc: "2.0", id, method, params });
		});
	}

	private handleStdout(chunk: string): void {
		this.stdoutBuf += chunk;
		const lines = this.stdoutBuf.split("\n");
		this.stdoutBuf = lines.pop() ?? "";
		for (const rawLine of lines) {
			const line = rawLine.trim();
			if (!line.startsWith("{")) continue;
			let msg: JsonRpcMessage;
			try {
				msg = JSON.parse(line) as JsonRpcMessage;
			} catch {
				continue;
			}
			// Response to our client -> agent request
			if (msg.id !== undefined && msg.id !== null && !msg.method) {
				const pending = typeof msg.id === "number" ? this.pending.get(msg.id) : undefined;
				if (!pending) continue;
				if (msg.error) {
					const code = msg.error.code ?? -1;
					const text = msg.error.message ?? "Unknown ACP error";
					pending.reject(new Error(`Antigravity ACP error (${code}): ${text}`));
				} else {
					pending.resolve(msg.result);
				}
				continue;
			}

			// Notification from agent -> client
			if (msg.method === "session/update" && (msg.id === undefined || msg.id === null)) {
				const p = msg.params as { sessionId?: string; update?: Record<string, unknown> } | undefined;
				if (p?.sessionId && p.update) {
					this.handlers.onSessionUpdate?.(p.sessionId, p.update);
				}
				continue;
			}

			// Incoming RPC request from agent -> client (permission / elicitation)
			if (msg.method && msg.id !== undefined && msg.id !== null) {
				void this.handleServerRequest(msg.id, msg.method, (msg.params ?? {}) as Record<string, unknown>);
			}
		}
	}

	private async handleServerRequest(id: number | string, method: string, params: Record<string, unknown>): Promise<void> {
		try {
			if (method === "session/request_permission") {
				const result = (await this.handlers.onPermissionRequest?.(params)) ?? { outcome: { outcome: "cancelled" } };
				this.send({ jsonrpc: "2.0", id, result });
				return;
			}
			if (method === "elicitation/create") {
				const result = (await this.handlers.onElicitationRequest?.(params)) ?? { action: "cancel" };
				this.send({ jsonrpc: "2.0", id, result });
				return;
			}
			this.send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not supported: ${method}` } });
		} catch (err) {
			this.send({
				jsonrpc: "2.0",
				id,
				error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
			});
		}
	}

	private failAll(err: Error): void {
		for (const [, entry] of this.pending) {
			entry.reject(err);
		}
		this.pending.clear();
	}
}

interface WarmBinding {
	key: string;
	piSessionId?: string;
	persistOnDisk: boolean;
	skipPermissions: boolean;
	hasMcpBridge: boolean;
	cwd: string;
	client: AgyAcpClient;
	state: AcpSessionState;
	mode: string;
	modelId: string;
	effort?: string;
	syncedCount: number;
	syncedFingerprint: string;
	lastUsedAt: number;
	busy: boolean;
	activeTurn?: ActiveTurnBridge;
	lastCleanupPromise?: Promise<void>;
}

function dialogueMessages(messages: readonly Message[]): Message[] {
	// Never forward Pi's coding-agent system prompt or tool declarations.
	// Antigravity runs its own unmodified native harness and system prompt.
	return messages.filter((m) => m.role === "user" || m.role === "assistant");
}

function messageTextOnly(message: Message): string {
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	const parts: string[] = [];
	for (const block of message.content) {
		if (block.type === "text" && block.text) parts.push(block.text);
	}
	return parts.join("\n");
}

function messageFingerprintText(message: Message): string {
	const text = messageTextOnly(message);
	if (typeof message.content === "string" || !Array.isArray(message.content)) return text;
	const calls: string[] = [];
	for (const block of message.content) {
		if (block.type === "toolCall") {
			calls.push(`c:${block.id}:${block.name}`);
		}
	}
	if (calls.length === 0) return text;
	return text ? `${text}\n${calls.join("\n")}` : calls.join("\n");
}

function fingerprintMessages(messages: readonly Message[]): string {
	const hash = createHash("sha256");
	for (const m of messages) {
		hash.update(m.role);
		hash.update("\0");
		hash.update(messageFingerprintText(m));
		hash.update("\0");
	}
	return hash.digest("hex");
}

function userMessageToBlocks(message: Message): AcpContentBlock[] {
	const blocks: AcpContentBlock[] = [];
	if (typeof message.content === "string") {
		if (message.content.trim()) blocks.push({ type: "text", text: message.content });
		return blocks;
	}
	if (!Array.isArray(message.content)) return blocks;
	for (const part of message.content) {
		if (part.type === "text") {
			const textPart = part as TextContent;
			if (textPart.text) blocks.push({ type: "text", text: textPart.text });
		} else if (part.type === "image") {
			const imgPart = part as ImageContent;
			if (imgPart.data && imgPart.mimeType) {
				blocks.push({ type: "image", mimeType: imgPart.mimeType, data: imgPart.data });
			}
		}
	}
	return blocks;
}

function buildPromptBlocks(dialogue: readonly Message[], syncedCount: number): AcpContentBlock[] {
	if (syncedCount > 0 && syncedCount < dialogue.length) {
		// Incremental turn on an active/resumed ACP session: send only new user message(s).
		const blocks: AcpContentBlock[] = [];
		for (const msg of dialogue.slice(syncedCount)) {
			if (msg.role === "user") blocks.push(...userMessageToBlocks(msg));
		}
		return blocks.length > 0 ? blocks : [{ type: "text", text: "Continue." }];
	}

	// Brand new ACP session.
	const lastUserIdx = findLastIndex(dialogue, (m) => m.role === "user");
	if (lastUserIdx < 0) return [{ type: "text", text: "Continue." }];

	// Pure first turn (single user message): forward directly with zero wrapper.
	if (lastUserIdx === 0 && dialogue.length === 1) {
		const blocks = userMessageToBlocks(dialogue[0]!);
		return blocks.length > 0 ? blocks : [{ type: "text", text: "Continue." }];
	}

	// Switched mid-conversation from another provider or forked history:
	// provide concise plain-text prior dialogue recap followed by the latest user prompt.
	const prior = dialogue.slice(0, lastUserIdx);
	const recapLines: string[] = [];
	for (const m of prior) {
		const text = messageTextOnly(m).trim();
		if (!text) continue;
		const clipped = text.length > 6_000 ? `${text.slice(0, 6_000)}\n...[truncated]` : text;
		recapLines.push(`${m.role === "user" ? "User" : "Assistant"}: ${clipped}`);
	}
	const latestBlocks = userMessageToBlocks(dialogue[lastUserIdx]!);
	if (recapLines.length === 0) return latestBlocks;

	let recap = recapLines.join("\n\n");
	if (recap.length > 40_000) recap = `...[earlier messages omitted]\n\n${recap.slice(-40_000)}`;
	return [
		{ type: "text", text: `Context from earlier in this conversation:\n\n${recap}\n\n---\nLatest user message:` },
		...latestBlocks,
	];
}

function formatToolUpdate(update: Record<string, unknown>, mode: ToolActivityMode): string | undefined {
	if (mode === "off") return undefined;
	const kind = String(update.sessionUpdate ?? "");
	if (kind === "plan") {
		const entries = Array.isArray(update.entries) ? update.entries : [];
		if (entries.length === 0) return undefined;
		const lines = entries.map((e: any) => `- [${String(e?.status ?? "")}] ${String(e?.content ?? "").slice(0, 300)}`);
		return `\n[Antigravity plan]\n${lines.join("\n")}\n`;
	}
	if (kind === "tool_call") {
		const title = cleanText(String(update.title ?? "tool"));
		const status = update.status ? ` (${String(update.status)})` : "";
		return `\n[agy tool] ${title}${status}\n`;
	}
	if (kind === "tool_call_update") {
		if (mode === "compact") return undefined;
		const title = cleanText(String(update.title ?? update.toolCallId ?? "tool"));
		const status = update.status ? ` (${String(update.status)})` : "";
		const details = extractToolContent(update.content);
		return `\n[agy tool update] ${title}${status}${details ? `\n${details}\n` : "\n"}`;
	}
	return undefined;
}

function extractToolContent(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const out: string[] = [];
	for (const item of content.slice(0, 4)) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		if (rec.type === "diff") {
			out.push(`[diff: ${String(rec.path ?? "file")}]`);
		} else if (rec.type === "content") {
			const inner = rec.content as Record<string, unknown> | undefined;
			if (inner?.type === "text" && typeof inner.text === "string") {
				out.push(cleanText(inner.text).slice(0, 1_500));
			}
		}
	}
	return out.join("\n").slice(0, 3_000);
}

function cleanText(text: string): string {
	return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "").trim();
}

function findLastIndex<T>(arr: readonly T[], pred: (item: T) => boolean): number {
	for (let i = arr.length - 1; i >= 0; i--) {
		if (pred(arr[i]!)) return i;
	}
	return -1;
}

function abortError(): Error {
	const err = new Error("Request aborted");
	err.name = "AbortError";
	return err;
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}

function isAbortError(err: unknown): boolean {
	return err instanceof Error && err.name === "AbortError";
}

export default function agyAcpUiExtension(pi: ExtensionAPI): void {
	let config = loadConfig();
	let models: Model<typeof API_ID>[] = [...FALLBACK_MODELS];
	let activeCtx: ExtensionContext | undefined;
	const warmBindings = new Map<string, WarmBinding>();
	const ephemeralBindings = new Map<string, WarmBinding>();
	const toolRegistry = new MirrorToolRegistry();
	const mirrorActivator = new MirrorToolActivator();
	const planWidget = new PlanWidgetController();
	const magpieReporter = new MagpieUsageReporter();
	const paseoMcpBridge = new PaseoMcpBridge({
		getTools: () => (typeof pi.getAllTools === "function" ? pi.getAllTools() : []),
	});
	let lastHostPromptStatus: {
		enabled: boolean;
		supported?: boolean;
		source: HostPromptSource;
		forwarded: boolean;
		bytes: number;
	} = {
		enabled: config.systemPromptForward,
		source: "none",
		forwarded: false,
		bytes: 0,
	};
	let latestEphemeralKey: string | undefined;
	let idleTimer: ReturnType<typeof setInterval> | undefined;
	let cachedTier: AgyTierInfo | undefined;
	let cachedAccount: AgyAccountInfo | undefined;

	function enrichAccountWithTier(account: AgyAccountInfo): AgyAccountInfo {
		if (account.tierName || account.tierId) return account;
		const persistedTier = lookupCachedTierForEmail(account.email);
		const fallbackTier = persistedTier ?? (account.email && cachedAccount?.email === account.email ? cachedTier : undefined);
		if (!fallbackTier) return account;
		return {
			...account,
			tierName: fallbackTier.name,
			tierId: fallbackTier.id,
		};
	}

	function recordTierFromState(state: AcpSessionState): void {
		const tier = state._meta?.antigravity?.tier;
		if (!tier || (!tier.name && !tier.id)) return;
		cachedTier = tier;
		const snapshot = readLocalCliAccountSnapshot(tier);
		const email = snapshot.email ?? cachedAccount?.email;
		if (email) {
			saveTierForEmail(email, tier);
		}
		if (cachedAccount && (!email || !cachedAccount.email || cachedAccount.email === email)) {
			cachedAccount = { ...cachedAccount, tierName: tier.name, tierId: tier.id };
		}
	}

	function resolveCurrentAccountSnapshot(): AgyAccountInfo {
		const snap = readLocalCliAccountSnapshot();
		const base =
			cachedAccount && (!snap.email || cachedAccount.email === snap.email)
				? { ...snap, ...cachedAccount }
				: snap;
		return enrichAccountWithTier(base);
	}

	function ensureIdleTimer(): void {
		if (idleTimer || warmBindings.size === 0) return;
		idleTimer = setInterval(() => {
			const now = Date.now();
			for (const [key, binding] of warmBindings) {
				if (!binding.busy && now - binding.lastUsedAt >= DEFAULT_IDLE_EVICT_MS) {
					warmBindings.delete(key);
					void binding.client.close();
				}
			}
			if (warmBindings.size === 0 && idleTimer) {
				clearInterval(idleTimer);
				idleTimer = undefined;
			}
		}, 30_000);
		idleTimer.unref?.();
	}

	async function evictIfFull(): Promise<void> {
		if (warmBindings.size < MAX_WARM_SESSIONS) return;
		const idle = [...warmBindings.values()]
			.filter((b) => !b.busy)
			.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
		if (idle[0]) {
			warmBindings.delete(idle[0].key);
			await idle[0].client.close();
		}
	}

	async function discoverModels(signal?: AbortSignal): Promise<Model<typeof API_ID>[]> {
		const agy = resolveAgyBinary();
		if (!agy) return [];
		const cwd = resolveUtilityCwd();
		const client = new AgyAcpClient(agy, cwd);
		let createdSessionId: string | undefined;
		try {
			await client.initialize(signal);
			const state = await client.newSession(cwd, signal);
			createdSessionId = state.sessionId;
			recordTierFromState(state);
			return projectAcpModels(state);
		} finally {
			await client.close();
			if (createdSessionId) removeAgyCliConversation(createdSessionId);
		}
	}

	async function handlePermission(params: Record<string, unknown>): Promise<unknown> {
		const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
		const options = Array.isArray(params.options)
			? (params.options as Array<{ optionId?: string; name?: string; kind?: string }>)
			: [];
		if (options.length === 0) return { outcome: { outcome: "cancelled" } };

		if (config.mode === "yolo") {
			const autoChoice =
				options.find((opt) => opt.kind === "allow_always" && opt.optionId) ??
				options.find((opt) => opt.kind === "allow_once" && opt.optionId) ??
				options.find((opt) => typeof opt.kind === "string" && opt.kind.startsWith("allow") && opt.optionId) ??
				options.find((opt) => typeof opt.name === "string" && /\b(allow|approve|yes)\b/i.test(opt.name) && opt.optionId);
			if (autoChoice?.optionId) {
				return { outcome: { outcome: "selected", optionId: autoChoice.optionId } };
			}
		}

		const ctx = activeCtx;
		if (!ctx?.hasUI) return { outcome: { outcome: "cancelled" } };

		const titleParts = [
			`Antigravity permission: ${String(toolCall.title ?? "Confirm action")}`,
			toolCall.rawInput ? JSON.stringify(toolCall.rawInput).slice(0, 400) : "",
		].filter(Boolean);
		const labels = options.map((opt, idx) => `${idx + 1}. ${opt.name ?? opt.optionId ?? "Option"}`);

		try {
			const selected = await ctx.ui.select(titleParts.join("\n"), labels);
			const index = selected ? labels.indexOf(selected) : -1;
			const chosen = index >= 0 ? options[index] : undefined;
			if (chosen?.optionId) {
				return { outcome: { outcome: "selected", optionId: chosen.optionId } };
			}
		} catch {
			// Cancelled or non-interactive UI.
		}
		return { outcome: { outcome: "cancelled" } };
	}

	async function handleElicitation(params: Record<string, unknown>): Promise<unknown> {
		const ctx = activeCtx;
		if (!ctx?.hasUI) return { action: "cancel" };
		const topMessage = typeof params.message === "string" && params.message.trim() ? params.message.trim() : "Antigravity asks:";
		const schema =
			params.requestedSchema && typeof params.requestedSchema === "object" && !Array.isArray(params.requestedSchema)
				? (params.requestedSchema as Record<string, unknown>)
				: undefined;
		const properties =
			schema?.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
				? (schema.properties as Record<string, Record<string, unknown>>)
				: undefined;
		const requiredSet = new Set(Array.isArray(schema?.required) ? schema.required.map(String) : []);

		if (!properties || Object.keys(properties).length === 0) {
			try {
				const answer = await ctx.ui.input(topMessage);
				if (answer === undefined) return { action: "cancel" };
				return { action: "accept", content: { answer } };
			} catch {
				return { action: "cancel" };
			}
		}

		const extractChoices = (prop: Record<string, unknown>): Array<{ value: string; label: string }> => {
			if (Array.isArray(prop.oneOf)) {
				const out: Array<{ value: string; label: string }> = [];
				for (const item of prop.oneOf) {
					if (!item || typeof item !== "object") continue;
					const rec = item as Record<string, unknown>;
					if (rec.const === undefined) continue;
					const value = String(rec.const);
					const label = typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : value;
					out.push({ value, label });
				}
				if (out.length > 0) return out;
			}
			if (Array.isArray(prop.enum)) {
				const enumNames = Array.isArray(prop.enumNames) ? prop.enumNames : [];
				return prop.enum.map((v, idx) => {
					const value = String(v);
					const name = typeof enumNames[idx] === "string" && String(enumNames[idx]).trim() ? String(enumNames[idx]).trim() : value;
					return { value, label: name };
				});
			}
			return [];
		};

		const propEntries = Object.entries(properties);
		const consumedOtherKeys = new Set<string>();
		for (const [key] of propEntries) {
			const otherKey = `${key}_other`;
			if (otherKey in properties) consumedOtherKeys.add(otherKey);
		}

		const content: Record<string, unknown> = {};
		try {
			for (const [key, prop] of propEntries) {
				if (consumedOtherKeys.has(key)) continue;
				if (!prop || typeof prop !== "object") continue;
				const fieldTitle =
					typeof prop.title === "string" && prop.title.trim()
						? prop.title.trim()
						: typeof prop.description === "string" && prop.description.trim()
							? prop.description.trim()
							: key;
				const promptHeader = propEntries.length === 1 || (propEntries.length === 2 && consumedOtherKeys.has(`${key}_other`))
					? `${topMessage}${fieldTitle && fieldTitle !== topMessage && fieldTitle !== key ? `\n${fieldTitle}` : ""}`
					: `${topMessage}\n${fieldTitle}`;

				const singleChoices = extractChoices(prop);
				const otherKey = `${key}_other`;
				const hasOtherField = otherKey in properties;

				if (singleChoices.length > 0) {
					const labels = singleChoices.map((c, idx) => `${idx + 1}. ${c.label}`);
					const otherLabel = hasOtherField ? `${labels.length + 1}. Other (custom input)…` : undefined;
					const options = otherLabel ? [...labels, otherLabel] : labels;
					const picked = await ctx.ui.select(promptHeader, options);
					if (picked === undefined) return { action: "cancel" };
					if (otherLabel && picked === otherLabel) {
						const otherDesc =
							typeof properties[otherKey]?.description === "string"
								? String(properties[otherKey].description)
								: "Enter custom answer:";
						const custom = await ctx.ui.input(`${promptHeader}\n${otherDesc}`);
						if (custom === undefined) return { action: "cancel" };
						content[otherKey] = custom;
					} else {
						const idx = labels.indexOf(picked);
						const chosen = idx >= 0 ? singleChoices[idx] : undefined;
						if (chosen) content[key] = chosen.value;
					}
					continue;
				}

				if (prop.type === "boolean") {
					const confirmed = await ctx.ui.confirm(topMessage, fieldTitle);
					content[key] = confirmed;
					continue;
				}

				if (prop.type === "array") {
					const itemsSchema =
						prop.items && typeof prop.items === "object" && !Array.isArray(prop.items)
							? (prop.items as Record<string, unknown>)
							: undefined;
					const multiChoices = itemsSchema ? extractChoices(itemsSchema) : [];
					if (multiChoices.length > 0) {
						const listing = multiChoices.map((c, idx) => `${idx + 1}. ${c.label}`).join("\n");
						const raw = await ctx.ui.input(
							`${promptHeader}\n${listing}\nEnter numbers or values separated by commas:`,
						);
						if (raw === undefined) return { action: "cancel" };
						const tokens = raw
							.split(/[,，]/u)
							.map((t) => t.trim())
							.filter(Boolean);
						const selected: string[] = [];
						for (const token of tokens) {
							const asNum = Number(token);
							if (Number.isInteger(asNum) && asNum >= 1 && asNum <= multiChoices.length) {
								selected.push(multiChoices[asNum - 1]!.value);
								continue;
							}
							const byLabel = multiChoices.find(
								(c) => c.value.toLowerCase() === token.toLowerCase() || c.label.toLowerCase() === token.toLowerCase(),
							);
							selected.push(byLabel ? byLabel.value : token);
						}
						content[key] = [...new Set(selected)];
						continue;
					}
				}

				const placeholder =
					typeof prop.default === "string" || typeof prop.default === "number" ? String(prop.default) : undefined;
				const raw = await ctx.ui.input(promptHeader, placeholder);
				if (raw === undefined) return { action: "cancel" };
				if (!raw && !requiredSet.has(key)) continue;
				if (prop.type === "number" || prop.type === "integer") {
					const parsed = Number(raw);
					content[key] = Number.isFinite(parsed) ? parsed : raw;
				} else {
					content[key] = raw;
				}
			}
			return { action: "accept", content };
		} catch {
			return { action: "cancel" };
		}
	}

	async function syncSessionSettings(
		binding: WarmBinding,
		model: Model<typeof API_ID>,
		reasoning: ThinkingLevel | undefined,
		signal?: AbortSignal,
	): Promise<void> {
		// 1. Mode (map client-side `yolo` to ACP `accept-edits`, paired with --dangerously-skip-permissions)
		const modeSelector = findSelector(binding.state, "mode");
		const advertisedModes = selectorOptions(modeSelector).map((o) => o.value);
		const desiredAcpMode = config.mode === "yolo" ? "accept-edits" : config.mode;
		const targetMode = advertisedModes.includes(desiredAcpMode)
			? desiredAcpMode
			: advertisedModes[0] ?? desiredAcpMode;
		if (modeSelector?.currentValue !== targetMode && targetMode) {
			const res = await binding.client.setConfigOption(binding.state.sessionId, modeSelector?.id ?? "mode", targetMode, signal);
			if (res.configOptions) binding.state.configOptions = res.configOptions;
			binding.mode = targetMode;
		}

		// 2. Model
		const modelSelector = findSelector(binding.state, "model");
		if (modelSelector?.currentValue !== model.id) {
			const res = await binding.client.setConfigOption(binding.state.sessionId, modelSelector?.id ?? "model", model.id, signal);
			if (res.configOptions) binding.state.configOptions = res.configOptions;
			binding.modelId = model.id;
		}

		// 3. Thinking level (only when model supports reasoning and ACP exposes thought_level)
		const thoughtSelector = findSelector(binding.state, "thought_level");
		if (model.reasoning && thoughtSelector) {
			const advertisedLevels = selectorOptions(thoughtSelector).map((o) => o.value);
			const desiredEffort = resolveDesiredEffort(model, reasoning, advertisedLevels, config.defaultEffort);
			if (desiredEffort && thoughtSelector.currentValue !== desiredEffort) {
				const res = await binding.client.setConfigOption(binding.state.sessionId, thoughtSelector.id, desiredEffort, signal);
				if (res.configOptions) binding.state.configOptions = res.configOptions;
				binding.effort = desiredEffort;
			}
		}
	}

	async function getOrCreateBinding(
		key: string,
		piSessionId: string | undefined,
		persistOnDisk: boolean,
		cwd: string,
		dialogue: readonly Message[],
		signal?: AbortSignal,
		hostPrompt?: { prompt?: string; source: HostPromptSource },
	): Promise<WarmBinding> {
		const wantSkipPermissions = config.mode === "yolo";
		const hasPaseoTools = paseoMcpBridge.availableToolNames().length > 0;
		const wantPaseoMcp = config.paseoMcp && config.toolActivity === "native" && hasPaseoTools;
		const appendSystemPrompt = hostPrompt?.prompt;
		let resumeAfterRestart: { acpSessionId: string; syncedCount: number; syncedFingerprint: string } | undefined;

		const existing = warmBindings.get(key);
		if (existing && existing.client.alive && existing.cwd === cwd) {
			// Verify Pi didn't rewind/fork/compact before our synced prefix.
			const prefixValid =
				dialogue.length > existing.syncedCount &&
				fingerprintMessages(dialogue.slice(0, existing.syncedCount)) === existing.syncedFingerprint;
			if (
				prefixValid &&
				existing.skipPermissions === wantSkipPermissions &&
				existing.hasMcpBridge === wantPaseoMcp
			) {
				existing.persistOnDisk = existing.persistOnDisk || persistOnDisk;
				existing.lastUsedAt = Date.now();
				return existing;
			}
			if (prefixValid && existing.syncedCount > 0) {
				// Mode or Paseo MCP bridge toggled: restart `agy acp` and resume the same ACP session seamlessly.
				resumeAfterRestart = {
					acpSessionId: existing.state.sessionId,
					syncedCount: existing.syncedCount,
					syncedFingerprint: existing.syncedFingerprint,
				};
			}
			// History diverged or launch config changed: close old process before creating replacement.
			warmBindings.delete(key);
			await existing.client.close();
		} else if (existing) {
			warmBindings.delete(key);
			await existing.client.close();
		}

		await evictIfFull();
		const agy = resolveAgyBinary();
		if (!agy) {
			throw new Error("Antigravity CLI (`agy`) not found. Install `agy` or set AGY_PATH.");
		}

		const mcpConfig = wantPaseoMcp ? await paseoMcpBridge.ensureStarted() : undefined;
		const mcpServers = mcpConfig ? [mcpConfig] : [];
		const hasMcpBridge = Boolean(mcpConfig);

		const client = new AgyAcpClient(agy, cwd, { dangerouslySkipPermissions: wantSkipPermissions });
		try {
			await client.initialize(signal);
			let state: AcpSessionState | undefined;
			let notifiedConfigOptions: AcpConfigOption[] | undefined;
			let syncedCount = 0;
			let syncedFingerprint = fingerprintMessages([]);

			client.setHandlers({
				onSessionUpdate: (_sid, update) => {
					if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
						notifiedConfigOptions = update.configOptions as AcpConfigOption[];
					}
				},
			});

			const tryResume = async (candidate: { acpSessionId: string; syncedCount: number; syncedFingerprint: string }) => {
				try {
					state = await client.resumeSession(candidate.acpSessionId, cwd, signal, mcpServers);
					syncedCount = candidate.syncedCount;
					syncedFingerprint = candidate.syncedFingerprint;
				} catch {
					try {
						state = await client.loadSession(candidate.acpSessionId, cwd, signal, mcpServers);
						syncedCount = candidate.syncedCount;
						syncedFingerprint = candidate.syncedFingerprint;
					} catch {
						// Fall back to fresh session.
					}
				}
			};

			if (resumeAfterRestart) {
				await tryResume(resumeAfterRestart);
			}

			// Try resuming persisted ACP session across Pi restarts when history prefix matches.
			if (!state && piSessionId && persistOnDisk) {
				const saved = loadSavedSessions()[piSessionId];
				if (
					saved &&
					saved.cwd === cwd &&
					saved.syncedCount > 0 &&
					dialogue.length > saved.syncedCount &&
					fingerprintMessages(dialogue.slice(0, saved.syncedCount)) === saved.syncedFingerprint
				) {
					await tryResume(saved);
				}
			}

			// Never send `_meta.antigravity.systemPrompt.append` on resume/load: `agy` stacks duplicates.
			if (!state) {
				const newSessionMeta = buildSessionNewMeta(appendSystemPrompt, client.canAppendSystemPrompt);
				lastHostPromptStatus = {
					enabled: config.systemPromptForward,
					supported: client.canAppendSystemPrompt,
					source: hostPrompt?.source ?? "none",
					forwarded: Boolean(newSessionMeta),
					bytes: newSessionMeta && appendSystemPrompt ? Buffer.byteLength(appendSystemPrompt, "utf8") : 0,
				};
				state = await client.newSession(cwd, signal, newSessionMeta, mcpServers);
			}
			recordTierFromState(state);
			if (notifiedConfigOptions && notifiedConfigOptions.length > 0) {
				state.configOptions = notifiedConfigOptions;
			}

			const binding: WarmBinding = {
				key,
				piSessionId,
				persistOnDisk,
				skipPermissions: wantSkipPermissions,
				hasMcpBridge,
				cwd,
				client,
				state,
				mode: String(findSelector(state, "mode")?.currentValue ?? "default"),
				modelId: String(findSelector(state, "model")?.currentValue ?? ""),
				effort: findSelector(state, "thought_level")?.currentValue as string | undefined,
				syncedCount,
				syncedFingerprint,
				lastUsedAt: Date.now(),
				busy: false,
			};

			if (piSessionId) {
				warmBindings.set(key, binding);
				ensureIdleTimer();
			}
			return binding;
		} catch (err) {
			await client.close();
			throw err;
		}
	}

	function recordExtraTurnUsage(
		model: Model<typeof API_ID>,
		extraUsage: Usage | undefined,
		isSessionTurn: boolean,
	): boolean {
		if (!isSessionTurn || !extraUsage || typeof pi.appendUsage !== "function") {
			return false;
		}
		try {
			pi.appendUsage({
				kind: "agy_turn_steps",
				provider: model.provider,
				model: model.id,
				usage: extraUsage,
				note: "Cumulative multi-step agy turn prompt usage",
			});
			return true;
		} catch {
			// Best-effort bookkeeping: e.g. extension invalidated mid-turn on reload must not fail a completed turn.
			return false;
		}
	}

	function resolveTurnSplitPolicy(isSessionTurn: boolean): TurnUsageSplitPolicy {
		if (!isSessionTurn) return "none";
		return typeof pi.appendUsage === "function" ? "split" : "cap-overflow-only";
	}

	function reportMagpieTurn(
		turn: {
			turnStartMs: number;
			firstContentAtMs?: number;
			firstTextAtMs?: number;
			modelId: string;
			effort?: string;
			sessionId?: string;
			usage: Usage;
			thoughtTokens: number;
			status: number;
			errorMessage?: string;
		},
	): void {
		magpieReporter.enqueue(
			{
				turnStartMs: turn.turnStartMs,
				turnEndMs: Date.now(),
				firstContentAtMs: turn.firstContentAtMs,
				firstTextAtMs: turn.firstTextAtMs,
				modelId: turn.modelId,
				effort: turn.effort,
				sessionId: turn.sessionId,
				inputTokens: turn.usage.input,
				outputTokens: turn.usage.output,
				cacheReadTokens: turn.usage.cacheRead,
				cacheWriteTokens: turn.usage.cacheWrite,
				reasoningTokens: turn.thoughtTokens,
				status: turn.status,
				errorMessage: turn.errorMessage,
			},
			{ enabled: config.magpieUsage, baseUrl: config.magpieUrl },
		);
	}

	function persistSyncedState(
		binding: WarmBinding,
		piSessionId: string | undefined,
		persistOnDisk: boolean,
		dialogue: readonly Message[],
		assistantMessage: AssistantMessage,
	): void {
		const afterDialogue: Message[] = [...dialogue, assistantMessage];
		binding.syncedCount = afterDialogue.length;
		binding.syncedFingerprint = fingerprintMessages(afterDialogue);
		binding.lastUsedAt = Date.now();

		if (piSessionId && persistOnDisk) {
			try {
				upsertSavedSession(piSessionId, {
					acpSessionId: binding.state.sessionId,
					cwd: binding.cwd,
					modelId: binding.modelId,
					syncedCount: binding.syncedCount,
					syncedFingerprint: binding.syncedFingerprint,
					updatedAt: Date.now(),
				});
			} catch {
				// Best-effort persistence: never fail a completed turn on lock contention.
			}
		}
	}

	function scheduleNativeTurnCleanup(
		binding: WarmBinding,
		activeTurn: ActiveTurnBridge,
		ephemeralCreated: boolean,
	): Promise<void> {
		if (binding.activeTurn === activeTurn) {
			binding.activeTurn = undefined;
		}
		activeTurn.dispose();
		planWidget.clear(activeCtx);
		if (!binding.client.alive) {
			warmBindings.delete(binding.key);
		}
		if (ephemeralCreated) {
			ephemeralBindings.delete(binding.key);
			if (latestEphemeralKey === binding.key) latestEphemeralKey = undefined;
		}
		const cleanup = (async () => {
			try {
				await activeTurn.cleanupPromise;
			} catch {
				// Errors from promptTask are already handled on the turn bridge.
			} finally {
				binding.busy = false;
				if (!binding.client.alive) {
					warmBindings.delete(binding.key);
				}
				if (ephemeralCreated) {
					const sid = binding.state.sessionId;
					await binding.client.close();
					removeAgyCliConversation(sid);
				}
			}
		})();
		binding.lastCleanupPromise = cleanup;
		return cleanup;
	}

	async function pumpNativeSubturn(
		binding: WarmBinding,
		activeTurn: ActiveTurnBridge,
		writer: PiStreamWriter,
		model: Model<typeof API_ID>,
		dialogue: readonly Message[],
		piSessionId: string | undefined,
		persistOnDisk: boolean,
		ephemeralCreated: boolean,
		isSessionTurn: boolean,
		options?: SimpleStreamOptions,
	): Promise<void> {
		const outcome = await activeTurn.drainSubturn({
			onThinking: (delta) => writer.thinking(delta),
			onText: (delta) => writer.text(delta),
			onToolBatch: (items) => {
				for (const item of items) {
					writer.toolCall({
						type: "toolCall",
						id: item.toolCallId,
						name: item.mirrorName,
						arguments: item.args,
					});
				}
			},
			signal: options?.signal,
		});

		if (outcome.kind === "toolUse") {
			// Intermediate sub-turns carry zero usage/cost so totals are counted once at the final sub-turn.
			writer.done("toolUse");
			return;
		}

		if (outcome.kind === "error") {
			const aborted = outcome.aborted || options?.signal?.aborted === true || isAbortError(outcome.error);
			const usage = activeTurn.finalUsage ?? emptyUsage();
			if (!activeTurn.usageReported) {
				activeTurn.usageReported = true;
				reportMagpieTurn({
					turnStartMs: activeTurn.promptStartMs ?? activeTurn.turnStartMs,
					firstContentAtMs: activeTurn.firstContentAtMs,
					firstTextAtMs: activeTurn.firstTextAtMs,
					modelId: model.id,
					effort: model.reasoning ? binding.effort ?? options?.reasoning : undefined,
					sessionId: persistOnDisk ? piSessionId : undefined,
					usage,
					thoughtTokens: activeTurn.reportedThoughtTokens,
					status: aborted ? 499 : 500,
					errorMessage: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
				});
			}
			const cleanup = scheduleNativeTurnCleanup(binding, activeTurn, ephemeralCreated);
			writer.fail(outcome.error, aborted);
			await cleanup;
			return;
		}

		if (outcome.stopReason === "cancelled") {
			const err = abortError();
			const usage = activeTurn.finalUsage ?? emptyUsage();
			if (!activeTurn.usageReported) {
				activeTurn.usageReported = true;
				reportMagpieTurn({
					turnStartMs: activeTurn.promptStartMs ?? activeTurn.turnStartMs,
					firstContentAtMs: activeTurn.firstContentAtMs,
					firstTextAtMs: activeTurn.firstTextAtMs,
					modelId: model.id,
					effort: model.reasoning ? binding.effort ?? options?.reasoning : undefined,
					sessionId: persistOnDisk ? piSessionId : undefined,
					usage,
					thoughtTokens: activeTurn.reportedThoughtTokens,
					status: 499,
					errorMessage: err.message,
				});
			}
			const cleanup = scheduleNativeTurnCleanup(binding, activeTurn, ephemeralCreated);
			writer.fail(err, true);
			await cleanup;
			return;
		}

		const messageUsage = activeTurn.messageUsage ?? activeTurn.finalUsage;
		if (messageUsage) {
			writer.message.usage = messageUsage;
		} else if (activeTurn.latestContextUsed !== undefined && activeTurn.latestContextUsed > 0) {
			writer.message.usage.totalTokens = activeTurn.latestContextUsed;
		}
		const reportedUsage = activeTurn.finalUsage ?? writer.message.usage;

		const executorError = detectExecutorError(outcome.stopReason, activeTurn.lastAssistantText);
		if (executorError) {
			const err = new Error(executorError);
			if (!activeTurn.usageReported) {
				activeTurn.usageReported = true;
				reportMagpieTurn({
					turnStartMs: activeTurn.promptStartMs ?? activeTurn.turnStartMs,
					firstContentAtMs: activeTurn.firstContentAtMs,
					firstTextAtMs: activeTurn.firstTextAtMs,
					modelId: model.id,
					effort: model.reasoning ? binding.effort ?? options?.reasoning : undefined,
					sessionId: persistOnDisk ? piSessionId : undefined,
					usage: reportedUsage,
					thoughtTokens: activeTurn.reportedThoughtTokens,
					status: 500,
					errorMessage: executorError,
				});
			}
			if (!activeTurn.extraUsageRecorded && recordExtraTurnUsage(model, activeTurn.extraUsage, isSessionTurn)) {
				activeTurn.extraUsageRecorded = true;
			}
			const cleanup = scheduleNativeTurnCleanup(binding, activeTurn, ephemeralCreated);
			writer.fail(err, false);
			await cleanup;
			return;
		}

		if (!activeTurn.usageReported) {
			activeTurn.usageReported = true;
			reportMagpieTurn({
				turnStartMs: activeTurn.promptStartMs ?? activeTurn.turnStartMs,
				firstContentAtMs: activeTurn.firstContentAtMs,
				firstTextAtMs: activeTurn.firstTextAtMs,
				modelId: model.id,
				effort: model.reasoning ? binding.effort ?? options?.reasoning : undefined,
				sessionId: persistOnDisk ? piSessionId : undefined,
				usage: reportedUsage,
				thoughtTokens: activeTurn.reportedThoughtTokens,
				status: 200,
			});
		}

		if (!activeTurn.extraUsageRecorded && recordExtraTurnUsage(model, activeTurn.extraUsage, isSessionTurn)) {
			activeTurn.extraUsageRecorded = true;
		}

		// Commit synced state and detach the active turn BEFORE ending the stream so an
		// immediate follow-up turn or retry always observes the committed prefix and state.
		persistSyncedState(binding, piSessionId, persistOnDisk, dialogue, writer.message);
		const cleanup = scheduleNativeTurnCleanup(binding, activeTurn, ephemeralCreated);
		writer.done(outcome.stopReason === "max_tokens" || outcome.stopReason === "max_turn_requests" ? "length" : "stop");
		await cleanup;
	}

	function runLegacyTurn(
		model: Model<typeof API_ID>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream {
		const writer = new PiStreamWriter(model);
		const isSessionTurn = options?.cacheRetention !== "none";
		const splitPolicy = resolveTurnSplitPolicy(isSessionTurn);
		const persistent = Boolean(options?.sessionId) && isSessionTurn;
		const piSessionId = persistent ? options?.sessionId : undefined;
		const sessionManager = activeCtx?.sessionManager;
		const persistOnDisk = Boolean(piSessionId) && (sessionManager ? Boolean(sessionManager.getSessionFile()) : true);
		const key = piSessionId ? `sid:${piSessionId}` : `ephemeral:${Date.now()}:${Math.random().toString(36).slice(2)}`;
		const cwd = activeCtx?.cwd || process.cwd();
		const dialogue = dialogueMessages(context.messages);
		const hostPrompt = config.systemPromptForward
			? extractAllowedSystemPromptDetailed(context.messages)
			: { source: "none" as const };

		void (async () => {
			let binding: WarmBinding | undefined;
			let ephemeralCreated = false;
			const turnEnteredMs = Date.now();
			let promptStartMs: number | undefined;
			let firstContentAtMs: number | undefined;
			let firstTextAtMs: number | undefined;
			let reportedThoughtTokens = 0;
			let reportedUsage: Usage | undefined;
			let extraUsageRecorded = false;
			let toolCallCount = 0;
			let usageReported = false;
			const reportTurnOnce = (status: number, errorMessage?: string) => {
				if (usageReported) return;
				usageReported = true;
				reportMagpieTurn({
					turnStartMs: promptStartMs ?? turnEnteredMs,
					firstContentAtMs,
					firstTextAtMs,
					modelId: model.id,
					effort: model.reasoning ? binding?.effort ?? options?.reasoning : undefined,
					sessionId: persistOnDisk ? piSessionId : undefined,
					usage: reportedUsage ?? writer.message.usage,
					thoughtTokens: reportedThoughtTokens,
					status,
					errorMessage,
				});
			};
			try {
				if (options?.signal?.aborted) throw abortError();
				writer.start();

				binding = await getOrCreateBinding(
					key,
					piSessionId,
					persistOnDisk,
					cwd,
					dialogue,
					options?.signal,
					hostPrompt,
				);
				ephemeralCreated = !piSessionId;
				binding.busy = true;

				await syncSessionSettings(binding, model, options?.reasoning, options?.signal);
				const promptBlocks = buildPromptBlocks(dialogue, binding.syncedCount);

				let latestContextUsed: number | undefined;
				binding.client.setHandlers({
					onSessionUpdate: (sid, update) => {
						if (sid !== binding?.state.sessionId) return;
						const kind = String(update.sessionUpdate ?? "");
						if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
							binding.state.configOptions = update.configOptions as AcpConfigOption[];
							return;
						}
						if (kind === "agent_message_chunk") {
							const content = update.content as { type?: string; text?: string } | undefined;
							if (content?.type === "text" && content.text) {
								const now = Date.now();
								if (firstContentAtMs === undefined) firstContentAtMs = now;
								if (firstTextAtMs === undefined) firstTextAtMs = now;
								writer.text(content.text);
							}
							return;
						}
						if (kind === "agent_thought_chunk") {
							const content = update.content as { type?: string; text?: string } | undefined;
							if (content?.type === "text" && content.text) {
								if (firstContentAtMs === undefined) firstContentAtMs = Date.now();
								writer.thinking(content.text);
							}
							return;
						}
						if (kind === "usage_update") {
							const used = typeof update.used === "number" ? update.used : undefined;
							if (used !== undefined && used > 0) {
								latestContextUsed = used;
								writer.message.usage.totalTokens = used;
							}
							return;
						}
						if (kind === "tool_call") {
							toolCallCount++;
						}
						if ((kind === "tool_call" || kind === "plan") && firstContentAtMs === undefined) {
							firstContentAtMs = Date.now();
						}
						const formatted = formatToolUpdate(update, config.toolActivity);
						if (formatted) writer.thinking(formatted);
					},
					onPermissionRequest: (params) => handlePermission(params),
					onElicitationRequest: (params) => handleElicitation(params),
				});

				promptStartMs = Date.now();
				const promptResult = await binding.client.prompt(binding.state.sessionId, promptBlocks, options?.signal);

				const usageBreakdown = buildTurnUsage(model, promptResult?.usage, latestContextUsed, {
					splitPolicy,
					stepCount: toolCallCount > 0 ? 2 : 1,
				});
				reportedUsage = usageBreakdown.fullUsage;
				reportedThoughtTokens = usageBreakdown.thoughtTokens;

				const stopReason = promptResult?.stopReason;
				if (stopReason === "cancelled") {
					throw abortError();
				}

				writer.message.usage = usageBreakdown.messageUsage;

				const legacyText = messageTextOnly(writer.message);
				const executorError = detectExecutorError(stopReason ?? "end_turn", legacyText);
				if (executorError) {
					if (!extraUsageRecorded && recordExtraTurnUsage(model, usageBreakdown.extraUsage, isSessionTurn)) {
						extraUsageRecorded = true;
					}
					throw new Error(executorError);
				}

				reportTurnOnce(200);
				if (!extraUsageRecorded && recordExtraTurnUsage(model, usageBreakdown.extraUsage, isSessionTurn)) {
					extraUsageRecorded = true;
				}
				persistSyncedState(binding, piSessionId, persistOnDisk, dialogue, writer.message);
				writer.done(stopReason === "max_tokens" || stopReason === "max_turn_requests" ? "length" : "stop");
			} catch (err) {
				const aborted = options?.signal?.aborted === true || isAbortError(err);
				reportTurnOnce(aborted ? 499 : 500, err instanceof Error ? err.message : String(err));
				if (binding && !binding.client.alive) {
					warmBindings.delete(key);
				}
				writer.fail(err, aborted);
			} finally {
				if (binding) {
					binding.busy = false;
					if (ephemeralCreated) {
						const sid = binding.state.sessionId;
						await binding.client.close();
						removeAgyCliConversation(sid);
					}
				}
			}
		})();

		return writer.stream;
	}

	function runTurn(
		model: Model<typeof API_ID>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream {
		if (config.toolActivity !== "native") {
			return runLegacyTurn(model, context, options);
		}

		const writer = new PiStreamWriter(model);
		const isSessionTurn = options?.cacheRetention !== "none";
		const splitPolicy = resolveTurnSplitPolicy(isSessionTurn);
		const persistent = Boolean(options?.sessionId) && isSessionTurn;
		const piSessionId = persistent ? options?.sessionId : undefined;
		const sessionManager = activeCtx?.sessionManager;
		const persistOnDisk = Boolean(piSessionId) && (sessionManager ? Boolean(sessionManager.getSessionFile()) : true);
		const existingKey = piSessionId ? `sid:${piSessionId}` : latestEphemeralKey;
		const existingBinding = existingKey
			? (piSessionId ? warmBindings.get(existingKey) : ephemeralBindings.get(existingKey))
			: undefined;
		const cwd = activeCtx?.cwd || process.cwd();
		const dialogue = dialogueMessages(context.messages);
		const hostPrompt = config.systemPromptForward
			? extractAllowedSystemPromptDetailed(context.messages)
			: { source: "none" as const };

		void (async () => {
			let binding: WarmBinding | undefined;
			let activeTurn: ActiveTurnBridge | undefined;
			let ephemeralCreated = false;
			let key = existingKey ?? (piSessionId ? `sid:${piSessionId}` : `ephemeral:${Date.now()}:${Math.random().toString(36).slice(2)}`);
			const turnEnteredMs = Date.now();

			try {
				if (options?.signal?.aborted) throw abortError();
				writer.start();

				// Continue reading the same in-flight ACP prompt across Pi toolUse sub-turns.
				if (existingBinding?.activeTurn) {
					const runningTurn = existingBinding.activeTurn;
					if (!hasTrailingNewUserMessage(dialogue, runningTurn.lastSeenDialogueLength)) {
						runningTurn.lastSeenDialogueLength = dialogue.length;
						await pumpNativeSubturn(
							existingBinding,
							runningTurn,
							writer,
							model,
							dialogue,
							piSessionId,
							persistOnDisk,
							!piSessionId,
							isSessionTurn,
							options,
						);
						return;
					}
					// Steering message arrived mid-turn: cancel the old prompt and wait for cleanup before starting the new turn.
					runningTurn.abort(abortError());
					await scheduleNativeTurnCleanup(existingBinding, runningTurn, !piSessionId);
				} else if (existingBinding?.lastCleanupPromise) {
					await existingBinding.lastCleanupPromise;
				}

				mirrorActivator.sync(pi, model.provider, true);
				if (!piSessionId) {
					key = `ephemeral:${Date.now()}:${Math.random().toString(36).slice(2)}`;
				}
				binding = await getOrCreateBinding(
					key,
					piSessionId,
					persistOnDisk,
					cwd,
					dialogue,
					options?.signal,
					hostPrompt,
				);
				if (binding.lastCleanupPromise) {
					await binding.lastCleanupPromise;
				}
				ephemeralCreated = !piSessionId;
				if (ephemeralCreated) {
					ephemeralBindings.set(key, binding);
					latestEphemeralKey = key;
				}
				binding.busy = true;

				await syncSessionSettings(binding, model, options?.reasoning, options?.signal);
				const promptBlocks = buildPromptBlocks(dialogue, binding.syncedCount);

				const turnBridge = new ActiveTurnBridge({
					sessionId: binding.state.sessionId,
					turnStartMs: turnEnteredMs,
					initialDialogueLength: dialogue.length,
					registry: toolRegistry,
					callbacks: {
						onUpdateSteps: (status, input) => {
							planWidget.updateFromToolCall(status, input, activeCtx);
						},
					},
					onCancelAgy: () => {
						if (binding?.client.alive) {
							binding.client.cancel(binding.state.sessionId);
						}
					},
				});
				activeTurn = turnBridge;
				binding.activeTurn = turnBridge;

				binding.client.setHandlers({
					onSessionUpdate: (sid, update) => {
						if (sid !== binding?.state.sessionId) return;
						const kind = String(update.sessionUpdate ?? "");
						if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
							binding.state.configOptions = update.configOptions as AcpConfigOption[];
							return;
						}
						if (kind === "agent_message_chunk") {
							const content = update.content as { type?: string; text?: string } | undefined;
							if (content?.type === "text" && content.text) {
								turnBridge.pushText(content.text);
							}
							return;
						}
						if (kind === "agent_thought_chunk") {
							const content = update.content as { type?: string; text?: string } | undefined;
							if (content?.type === "text" && content.text) {
								turnBridge.pushThinking(content.text);
							}
							return;
						}
						if (kind === "usage_update") {
							const used = typeof update.used === "number" ? update.used : undefined;
							if (used !== undefined && used > 0) {
								turnBridge.latestContextUsed = used;
							}
							return;
						}
						if (kind === "plan") {
							if (turnBridge.firstContentAtMs === undefined) turnBridge.firstContentAtMs = Date.now();
							planWidget.updateFromPlan(update, activeCtx);
							return;
						}
						if (kind === "tool_call" || kind === "tool_call_update") {
							turnBridge.handleToolUpdate(update);
						}
					},
					onPermissionRequest: (params) => handlePermission(params),
					onElicitationRequest: (params) => handleElicitation(params),
				});

				turnBridge.promptStartMs = Date.now();
				const promptTask = binding.client
					.prompt(binding.state.sessionId, promptBlocks, turnBridge.promptAbortController.signal)
					.then((promptResult) => {
						const usageBreakdown = buildTurnUsage(
							model,
							promptResult?.usage,
							turnBridge.latestContextUsed,
							{
								splitPolicy,
								stepCount: Math.max(1 + turnBridge.subturnCount, turnBridge.tools.size > 0 ? 2 : 1),
							},
						);
						turnBridge.completePrompt(promptResult?.stopReason ?? "end_turn", usageBreakdown);
					})
					.catch((err) => {
						const aborted =
							turnBridge.isAborted ||
							options?.signal?.aborted === true ||
							isAbortError(err);
						turnBridge.failPrompt(err, aborted);
					});
				turnBridge.cleanupPromise = promptTask;

				await pumpNativeSubturn(
					binding,
					turnBridge,
					writer,
					model,
					dialogue,
					piSessionId,
					persistOnDisk,
					ephemeralCreated,
					isSessionTurn,
					options,
				);
			} catch (err) {
				const aborted = options?.signal?.aborted === true || isAbortError(err);
				const usage = activeTurn?.finalUsage ?? emptyUsage();
				if (!activeTurn?.usageReported) {
					if (activeTurn) activeTurn.usageReported = true;
					reportMagpieTurn({
						turnStartMs: activeTurn?.promptStartMs ?? turnEnteredMs,
						firstContentAtMs: activeTurn?.firstContentAtMs,
						firstTextAtMs: activeTurn?.firstTextAtMs,
						modelId: model.id,
						effort: model.reasoning ? binding?.effort ?? options?.reasoning : undefined,
						sessionId: persistOnDisk ? piSessionId : undefined,
						usage,
						thoughtTokens: activeTurn?.reportedThoughtTokens ?? 0,
						status: aborted ? 499 : 500,
						errorMessage: err instanceof Error ? err.message : String(err),
					});
				}
				if (activeTurn && binding) {
					activeTurn.abort(err instanceof Error ? err : new Error(String(err)));
					const cleanup = scheduleNativeTurnCleanup(binding, activeTurn, ephemeralCreated);
					writer.fail(err, aborted);
					await cleanup;
				} else {
					planWidget.clear(activeCtx);
					if (binding && !binding.client.alive) warmBindings.delete(key);
					if (binding) {
						binding.busy = false;
						if (ephemeralCreated) {
							ephemeralBindings.delete(key);
							if (latestEphemeralKey === key) latestEphemeralKey = undefined;
							const sid = binding.state.sessionId;
							await binding.client.close();
							removeAgyCliConversation(sid);
						}
					}
					writer.fail(err, aborted);
				}
			}
		})();

		return writer.stream;
	}

	const provider: Provider<typeof API_ID> = {
		id: PROVIDER_ID,
		name: "Antigravity CLI (ACP UI)",
		auth: {
			apiKey: {
				name: "Local Antigravity CLI (agy)",
				check: async () => {
					const agy = resolveAgyBinary();
					return agy ? { type: "api_key", source: `local agy (${agy})` } : undefined;
				},
				resolve: async () => {
					const agy = resolveAgyBinary();
					if (!agy) return undefined;
					return { auth: { apiKey: "local-agy-cli" }, source: `local agy (${agy})` };
				},
			},
		},
		getModels: () => models,
		async refreshModels(context: RefreshModelsContext) {
			if (!context.allowNetwork) {
				const storedModels = context.stored?.models ?? [];
				const restored = restorePersistedModels(storedModels);
				if (restored.length === 0) return;
				const storedCosts = new Map<string, Partial<Model<typeof API_ID>>["cost"]>();
				for (const raw of storedModels) {
					if (!raw || typeof raw !== "object") continue;
					const entry = raw as Partial<Model<typeof API_ID>>;
					if (entry.provider !== PROVIDER_ID || entry.api !== API_ID) continue;
					const id = typeof entry.id === "string" ? entry.id.trim() : "";
					if (!id || storedCosts.has(id)) continue;
					storedCosts.set(id, entry.cost);
				}
				const costChanged = restored.some((m) => !costsEqual(storedCosts.get(m.id), m.cost));
				await context.publish({
					...(costChanged
						? { persist: { models: restored, checkedAt: context.stored?.checkedAt ?? Date.now() } }
						: {}),
					update: () => {
						models = restored;
					},
				});
				return;
			}
			let discovered: Model<typeof API_ID>[];
			try {
				discovered = await discoverModels(context.signal);
			} catch {
				return;
			}
			if (discovered.length === 0) return;
			await context.publish({
				persist: { models: discovered, checkedAt: Date.now() },
				update: () => {
					models = discovered;
				},
			});
		},
		stream: (model, context, options) => runTurn(model, context, options as SimpleStreamOptions | undefined),
		streamSimple: (model, context, options) => runTurn(model, context, options),
	};

	pi.registerProvider(provider);
	registerMirrorTools(pi, toolRegistry, (executor) => paseoMcpBridge.attachExecutor(executor));

	pi.on("session_start", (_event, ctx) => {
		activeCtx = ctx;
		mirrorActivator.sync(pi, ctx.model?.provider, config.toolActivity === "native");
	});
	pi.on("model_select", (event, ctx) => {
		activeCtx = ctx;
		mirrorActivator.sync(pi, event.model?.provider, config.toolActivity === "native");
		if (event.model?.provider !== PROVIDER_ID) {
			planWidget.clear(ctx);
		}
	});
	pi.on("before_agent_start", (event, ctx) => {
		activeCtx = ctx;
		mirrorActivator.sync(
			pi,
			ctx.model?.provider,
			config.toolActivity === "native",
			event.systemPromptOptions?.selectedTools,
		);
	});
	pi.on("turn_start", (_event, ctx) => {
		activeCtx = ctx;
	});
	const onProcessExit = () => {
		for (const binding of warmBindings.values()) {
			binding.client.forceKillSync();
		}
		for (const binding of ephemeralBindings.values()) {
			binding.client.forceKillSync();
		}
		warmBindings.clear();
		ephemeralBindings.clear();
	};
	process.once("exit", onProcessExit);

	pi.on("session_shutdown", async () => {
		process.off("exit", onProcessExit);
		if (idleTimer) {
			clearInterval(idleTimer);
			idleTimer = undefined;
		}
		planWidget.clear(activeCtx);
		const bindings = [...warmBindings.values(), ...ephemeralBindings.values()];
		warmBindings.clear();
		ephemeralBindings.clear();
		latestEphemeralKey = undefined;
		for (const b of bindings) {
			if (b.activeTurn) {
				b.activeTurn.abort(abortError());
				b.activeTurn.dispose();
				b.activeTurn = undefined;
			}
		}
		await Promise.allSettled([
			magpieReporter.flush(1_500),
			paseoMcpBridge.close(),
			...bindings.map(async (b) => {
				await b.client.close();
				if (!b.persistOnDisk) removeAgyCliConversation(b.state.sessionId);
			}),
		]);
	});

	pi.registerCommand("agy", {
		description: "Inspect account/quota or configure the Antigravity CLI (ACP UI) provider",
		getArgumentCompletions: (argumentPrefix: string) => {
			const trimmedStart = argumentPrefix.trimStart();
			const subcommands = [
				{ value: "status", label: "status", description: "Show status, current account, and models" },
				{ value: "account", label: "account", description: "Query live signed-in Antigravity account" },
				{ value: "usage", label: "usage", description: "Query live model quota & account" },
				{ value: "quota", label: "quota", description: "Alias for usage" },
				{ value: "credits", label: "credits", description: "Query remaining G1 AI credits" },
				{ value: "mode", label: "mode", description: "Set ACP approval mode (yolo|accept-edits|default|plan)" },
				{ value: "default-effort", label: "default-effort", description: "Set fallback effort when reasoning is unspecified (auto|low|medium|high|xhigh|max)" },
				{ value: "tool-activity", label: "tool-activity", description: "Set tool display mode (native|compact|full|off)" },
				{ value: "system-prompt", label: "system-prompt", description: "Toggle allowlisted host prompt forwarding (on|off|status)" },
				{ value: "paseo-mcp", label: "paseo-mcp", description: "Toggle loopback MCP bridge for Paseo host tools (on|off|status)" },
				{ value: "magpie", label: "magpie", description: "Configure local Magpie usage reporting (on|off|status|url)" },
				{ value: "refresh", label: "refresh", description: "Refresh models from local agy acp" },
			];

			const parts = trimmedStart.split(/\s+/);
			const endsWithSpace = /\s$/u.test(argumentPrefix);
			if (parts.length <= 1 && !endsWithSpace) {
				const prefix = (parts[0] ?? "").toLowerCase();
				const matched = subcommands.filter((item) => item.value.startsWith(prefix));
				return matched.length > 0 ? matched : null;
			}

			const first = (parts[0] ?? "").toLowerCase();
			const secondPrefix = (endsWithSpace ? "" : parts[1] ?? "").toLowerCase();
			if (first === "mode") {
				const modes = [
					{ value: "mode yolo", label: "yolo", description: "Auto-approve everything (default)" },
					{ value: "mode accept-edits", label: "accept-edits", description: "Auto-approve edits; ask for commands" },
					{ value: "mode default", label: "default", description: "Ask before edits and commands" },
					{ value: "mode plan", label: "plan", description: "Read-only planning & review" },
				];
				const matched = modes.filter((m) => m.label.startsWith(secondPrefix));
				return matched.length > 0 ? matched : null;
			}
			if (first === "tool-activity") {
				const levels = [
					{ value: "tool-activity native", label: "native", description: "Native Pi tool cards & plan widget (default)" },
					{ value: "tool-activity compact", label: "compact", description: "Legacy: tool titles and plan summaries in thinking" },
					{ value: "tool-activity full", label: "full", description: "Legacy: include detailed tool updates in thinking" },
					{ value: "tool-activity off", label: "off", description: "Hide tool activity lines" },
				];
				const matched = levels.filter((l) => l.label.startsWith(secondPrefix));
				return matched.length > 0 ? matched : null;
			}
			if (first === "system-prompt") {
				const opts = [
					{ value: "system-prompt status", label: "status", description: "Show host prompt forwarding status" },
					{ value: "system-prompt on", label: "on", description: "Forward allowlisted paseo_system_prompt on session/new (default)" },
					{ value: "system-prompt off", label: "off", description: "Do not forward host system prompt sections" },
				];
				const matched = opts.filter((o) => o.label.startsWith(secondPrefix));
				return matched.length > 0 ? matched : null;
			}
			if (first === "default-effort") {
				const opts = [
					{ value: "default-effort auto", label: "auto", description: "Gemini=high, Claude=medium (matches native antigravity)" },
					{ value: "default-effort low", label: "low", description: "Default to low when unspecified" },
					{ value: "default-effort medium", label: "medium", description: "Default to medium when unspecified" },
					{ value: "default-effort high", label: "high", description: "Default to high when unspecified" },
					{ value: "default-effort xhigh", label: "xhigh", description: "Default to xhigh when supported" },
					{ value: "default-effort max", label: "max", description: "Default to max when supported" },
				];
				const matched = opts.filter((o) => o.label.startsWith(secondPrefix));
				return matched.length > 0 ? matched : null;
			}
			if (first === "paseo-mcp") {
				const opts = [
					{ value: "paseo-mcp status", label: "status", description: "Show Paseo MCP bridge status and reachable tools" },
					{ value: "paseo-mcp on", label: "on", description: "Expose Pi's paseo host tools to agy acp via loopback MCP (default)" },
					{ value: "paseo-mcp off", label: "off", description: "Keep mcpServers empty" },
				];
				const matched = opts.filter((o) => o.label.startsWith(secondPrefix));
				return matched.length > 0 ? matched : null;
			}
			if (first === "magpie") {
				const opts = [
					{ value: "magpie status", label: "status", description: "Show Magpie usage reporting status & counters" },
					{ value: "magpie on", label: "on", description: "Enable non-proxy Magpie usage reporting (default)" },
					{ value: "magpie off", label: "off", description: "Disable Magpie usage reporting" },
					{ value: "magpie url", label: "url", description: "Set or reset Magpie gateway URL" },
				];
				const matched = opts.filter((o) => o.label.startsWith(secondPrefix));
				return matched.length > 0 ? matched : null;
			}
			return null;
		},
		handler: async (args, ctx) => {
			activeCtx = ctx;
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = (parts[0] || "status").toLowerCase();

			if (sub === "account" || sub === "whoami" || sub === "me") {
				const agy = resolveAgyBinary();
				if (!agy) {
					ctx.ui.notify("Antigravity CLI (`agy`) not found. Install `agy` or set AGY_PATH.", "error");
					return;
				}
				ctx.ui.notify("Querying current Antigravity account via local `agy`…", "info");
				try {
					const report = await queryAgyUsageAndAccount(agy, resolveUtilityCwd());
					report.account = enrichAccountWithTier(report.account);
					cachedAccount = report.account;
					ctx.ui.notify(formatAccountReport(report), "info");
				} catch (err) {
					ctx.ui.notify(`Account query failed: ${err instanceof Error ? err.message : String(err)}`, "error");
				}
				return;
			}

			if (sub === "usage" || sub === "quota") {
				const agy = resolveAgyBinary();
				if (!agy) {
					ctx.ui.notify("Antigravity CLI (`agy`) not found. Install `agy` or set AGY_PATH.", "error");
					return;
				}
				ctx.ui.notify("Querying Antigravity account & quota via local `agy usage`…", "info");
				try {
					const report = await queryAgyUsageAndAccount(agy, resolveUtilityCwd());
					report.account = enrichAccountWithTier(report.account);
					cachedAccount = report.account;
					ctx.ui.notify(formatUsageReport(report), "info");
				} catch (err) {
					ctx.ui.notify(`Quota query failed: ${err instanceof Error ? err.message : String(err)}`, "error");
				}
				return;
			}

			if (sub === "credits") {
				const agy = resolveAgyBinary();
				if (!agy) {
					ctx.ui.notify("Antigravity CLI (`agy`) not found. Install `agy` or set AGY_PATH.", "error");
					return;
				}
				ctx.ui.notify("Querying remaining G1 AI credits via local `agy`…", "info");
				try {
					const report = await queryAgyCredits(agy, resolveUtilityCwd());
					report.account = enrichAccountWithTier(report.account);
					cachedAccount = report.account;
					const creditLine =
						report.remainingCredits !== undefined
							? `Remaining AI credits: ${report.remainingCredits}`
							: report.rawResponse || "No credits data returned.";
					ctx.ui.notify(
						`Antigravity AI Credits\nAccount: ${formatAccountSummary(report.account)}\n${creditLine}`,
						"info",
					);
				} catch (err) {
					ctx.ui.notify(`Credits query failed: ${err instanceof Error ? err.message : String(err)}`, "error");
				}
				return;
			}

			if (sub === "mode") {
				const requested = parts[1];
				if (!requested) {
					const choice = await ctx.ui.select("Antigravity ACP mode", [
						"yolo — auto-approve everything: edits, commands & tools (default)",
						"accept-edits — auto-approve workspace edits; ask for commands",
						"default — ask before edits and commands",
						"plan — read-only planning & review",
					]);
					if (!choice) return;
					const picked = choice.split(" ", 1)[0];
					if (isAgyMode(picked)) {
						config = { ...config, mode: picked };
						saveConfig(config);
						ctx.ui.notify(`Antigravity ACP mode set to: ${picked}`, "info");
					}
					return;
				}
				if (!isAgyMode(requested)) {
					ctx.ui.notify("Usage: /agy mode [yolo|accept-edits|default|plan]", "warning");
					return;
				}
				config = { ...config, mode: requested };
				saveConfig(config);
				ctx.ui.notify(`Antigravity ACP mode set to: ${requested}`, "info");
				return;
			}

			if (sub === "tool-activity") {
				const requested = parts[1];
				if (!requested) {
					const choice = await ctx.ui.select("Antigravity tool activity display", [
						"native — native Pi tool cards & plan widget (default)",
						"compact — legacy tool call titles & plans in thinking",
						"full — legacy tool call update details in thinking",
						"off — hide tool activity lines",
					]);
					if (!choice) return;
					const picked = choice.split(" ", 1)[0];
					if (isToolActivityMode(picked)) {
						config = { ...config, toolActivity: picked };
						saveConfig(config);
						mirrorActivator.sync(pi, ctx.model?.provider, config.toolActivity === "native");
						if (picked !== "native") planWidget.clear(ctx);
						ctx.ui.notify(`Antigravity tool activity display: ${picked}`, "info");
					}
					return;
				}
				if (!isToolActivityMode(requested)) {
					ctx.ui.notify("Usage: /agy tool-activity [native|compact|full|off]", "warning");
					return;
				}
				config = { ...config, toolActivity: requested };
				saveConfig(config);
				mirrorActivator.sync(pi, ctx.model?.provider, config.toolActivity === "native");
				if (requested !== "native") planWidget.clear(ctx);
				ctx.ui.notify(`Antigravity tool activity display: ${requested}`, "info");
				return;
			}

			if (sub === "default-effort") {
				const requested = parts[1]?.toLowerCase();
				if (!requested) {
					ctx.ui.notify(
						`Default effort (when reasoning is unspecified): ${config.defaultEffort}\nauto = Gemini high, Claude medium (Paseo UI overrides this with its own default "medium" unless set in agentProfiles or chat).\nUsage: /agy default-effort [auto|low|medium|high|xhigh|max]`,
						"info",
					);
					return;
				}
				if (!isDefaultEffortSetting(requested)) {
					ctx.ui.notify("Usage: /agy default-effort [auto|low|medium|high|xhigh|max]", "warning");
					return;
				}
				config = { ...config, defaultEffort: requested };
				saveConfig(config);
				ctx.ui.notify(`Antigravity default effort set to: ${requested}`, "info");
				return;
			}

			if (sub === "system-prompt") {
				const action = (parts[1] ?? "status").toLowerCase();
				if (action === "on" || action === "off") {
					config = { ...config, systemPromptForward: action === "on" };
					saveConfig(config);
					ctx.ui.notify(
						`Host systemPrompt.append forwarding (session/new only): ${action}`,
						"info",
					);
					return;
				}
				if (action !== "status") {
					ctx.ui.notify("Usage: /agy system-prompt [status|on|off]", "warning");
					return;
				}
				const lastNote =
					lastHostPromptStatus.supported === undefined
						? "no new ACP session opened yet in this process"
						: `last session/new: forwarded=${lastHostPromptStatus.forwarded}, source=${lastHostPromptStatus.source}, bytes=${lastHostPromptStatus.bytes}, agyAppendSupported=${lastHostPromptStatus.supported}`;
				ctx.ui.notify(
					`Host systemPrompt.append forwarding: ${config.systemPromptForward ? "on" : "off"} (allowlist: paseo_system_prompt; includes Paseo profile systemPrompt + plugins)\n${lastNote}`,
					"info",
				);
				return;
			}

			if (sub === "paseo-mcp") {
				const action = (parts[1] ?? "status").toLowerCase();
				if (action === "on" || action === "off") {
					config = { ...config, paseoMcp: action === "on" };
					saveConfig(config);
					ctx.ui.notify(
						`Paseo host tool loopback MCP bridge: ${action}${action === "on" && config.toolActivity !== "native" ? " (requires /agy tool-activity native)" : ""}`,
						"info",
					);
					return;
				}
				if (action !== "status") {
					ctx.ui.notify("Usage: /agy paseo-mcp [status|on|off]", "warning");
					return;
				}
				const toolNames = paseoMcpBridge.availableToolNames();
				const lines = [
					`Paseo MCP bridge: ${config.paseoMcp ? "on" : "off"}`,
					`Tool activity requirement: ${config.toolActivity === "native" ? "satisfied (native)" : `inactive (current: ${config.toolActivity}; switch to native)`}`,
					`Loopback listener: ${paseoMcpBridge.isListening ? paseoMcpBridge.url : "not started (starts lazily on next ACP session)"}`,
					`Reachable Paseo tools (${toolNames.length}): ${toolNames.length > 0 ? toolNames.slice(0, 12).join(", ") + (toolNames.length > 12 ? ` (+${toolNames.length - 12} more)` : "") : "none in this Pi session"}`,
				];
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			if (sub === "magpie") {
				const action = (parts[1] ?? "status").toLowerCase();
				if (action === "on" || action === "off") {
					config = { ...config, magpieUsage: action === "on" };
					saveConfig(config);
					ctx.ui.notify(
						`Magpie usage reporting: ${action} (${buildMagpieUsageEndpoint(config.magpieUrl)})`,
						"info",
					);
					return;
				}
				if (action === "url") {
					const rawUrl = parts[2];
					if (!rawUrl) {
						ctx.ui.notify(
							`Current Magpie URL: ${config.magpieUrl}\nUsage: /agy magpie url <http://127.0.0.1:3425|reset>`,
							"info",
						);
						return;
					}
					const nextUrl = rawUrl.toLowerCase() === "reset" ? DEFAULT_MAGPIE_URL : normalizeMagpieBaseUrl(rawUrl);
					config = { ...config, magpieUrl: nextUrl };
					saveConfig(config);
					ctx.ui.notify(`Magpie usage endpoint set to: ${buildMagpieUsageEndpoint(nextUrl)}`, "info");
					return;
				}
				if (action !== "status") {
					ctx.ui.notify("Usage: /agy magpie [status|on|off|url <baseUrl|reset>]", "warning");
					return;
				}
				const effective = resolveEffectiveMagpieConfig({ enabled: config.magpieUsage, baseUrl: config.magpieUrl });
				const stats = magpieReporter.getStats();
				const lines = [
					"Magpie Usage Reporting (Non-proxy Accounting)",
					`Enabled: ${effective.enabled ? "on" : "off"}`,
					`Endpoint: ${buildMagpieUsageEndpoint(effective.baseUrl)}`,
					`Session totals: accepted=${stats.accepted} | skipped=${stats.skipped} | failed=${stats.failed}`,
				];
				if (stats.lastOutcome) {
					lines.push(`Last result: ${stats.lastOutcome}${stats.lastError ? ` (${stats.lastError})` : ""}`);
				}
				lines.push("Commands: /agy magpie [on|off|status|url <baseUrl|reset>]");
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			if (sub === "refresh") {
				ctx.ui.notify("Discovering models from local `agy acp`…", "info");
				try {
					const discovered = await discoverModels();
					if (discovered.length > 0) {
						models = discovered;
						ctx.ui.notify(
							`Discovered ${discovered.length} models:\n${discovered.map((m) => `- agy/${m.id} (${m.name})`).join("\n")}`,
							"info",
						);
					} else {
						ctx.ui.notify("No models returned by `agy acp`. Check `agy` sign-in.", "warning");
					}
				} catch (err) {
					ctx.ui.notify(`Model refresh failed: ${err instanceof Error ? err.message : String(err)}`, "error");
				}
				return;
			}

			const agy = resolveAgyBinary();
			const account = resolveCurrentAccountSnapshot();
			const effectiveMagpie = resolveEffectiveMagpieConfig({ enabled: config.magpieUsage, baseUrl: config.magpieUrl });
			const paseoToolCount = paseoMcpBridge.availableToolNames().length;
			const paseoBridgeState = !config.paseoMcp
				? "off"
				: config.toolActivity !== "native"
					? "inactive (needs native)"
					: paseoToolCount === 0
						? "idle (no paseo tools)"
						: paseoMcpBridge.isListening
							? `on (${paseoToolCount} tools)`
							: `ready (${paseoToolCount} tools)`;
			const lines = [
				`Antigravity CLI (ACP UI) v${EXTENSION_VERSION}`,
				`Account: ${formatAccountSummary(account)}`,
				`Binary: ${agy ?? "not found"}`,
				`Mode: ${config.mode} | Default effort: ${config.defaultEffort} | Tool activity: ${config.toolActivity}`,
				`Host prompt: ${config.systemPromptForward ? "on" : "off"} (paseo_system_prompt${lastHostPromptStatus.forwarded ? `, ${lastHostPromptStatus.bytes}B` : ""}) | Paseo MCP: ${paseoBridgeState}`,
				`Magpie usage: ${effectiveMagpie.enabled ? `on (${effectiveMagpie.baseUrl})` : "off"}`,
				`Warm sessions: ${warmBindings.size}`,
				`Models (${models.length}): ${models.map((m) => m.id).join(", ")}`,
				"Commands: /agy [status|account|usage|quota|credits|mode|default-effort|tool-activity|system-prompt|paseo-mcp|magpie|refresh]",
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}

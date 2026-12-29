import type { AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import type { Message, Usage } from "@earendil-works/pi-ai";

export const MIRROR_TOOL_NAMES = [
	"agy_read",
	"agy_edit",
	"agy_write",
	"agy_bash",
	"agy_search",
	"agy_tool",
] as const;

export type MirrorToolName = (typeof MIRROR_TOOL_NAMES)[number];
export const MIRROR_TOOL_SET: ReadonlySet<string> = new Set(MIRROR_TOOL_NAMES);

export type CanonicalToolStatus = "pending" | "in_progress" | "completed" | "failed" | "cancelled";

export const DEFAULT_BATCH_WINDOW_MS = 50;
const MAX_BATCH_SIZE = 16;
const MAX_OUTPUT_CHARS = 24_000;
const MAX_PROGRESS_CHARS = 8_000;
const MAX_DIFF_PREVIEW_CHARS = 16_000;
const MAX_DIFF_PREVIEW_LINES = 200;

export interface AcpDiffBlock {
	path: string;
	oldText: string;
	newText: string;
}

export interface ToolCallSnapshot {
	toolCallId: string;
	nativeName?: string;
	title: string;
	kind?: string;
	status: CanonicalToolStatus;
	rawInput?: unknown;
	rawOutput?: unknown;
	outputSource?: "native" | "synthetic";
	locations: string[];
	textBlocks: string[];
	diffBlocks: AcpDiffBlock[];
	hasExplicitContent: boolean;
}

export interface MirrorToolDetails {
	toolCallId: string;
	mirrorName: MirrorToolName;
	nativeName?: string;
	title: string;
	kind?: string;
	status: CanonicalToolStatus;
	command?: string;
	filePath?: string;
	startLine?: number;
	endLine?: number;
	query?: string;
	exitCode?: number | null;
	diffPath?: string;
	diffAdded?: number;
	diffRemoved?: number;
	diffPreview?: string;
	lineCount?: number;
	byteSize?: number;
	outputPreview?: string;
	truncated?: boolean;
	errorMessage?: string;
}

export interface MirrorToolArgs extends Record<string, unknown> {
	toolCallId: string;
	title: string;
	nativeName?: string;
	command?: string;
	path?: string;
	startLine?: number;
	endLine?: number;
	query?: string;
	mcpServer?: string;
	mcpTool?: string;
}

export type TurnQueueEvent =
	| { type: "thinking"; delta: string }
	| { type: "text"; delta: string }
	| { type: "tool_call"; toolCallId: string }
	| { type: "done"; stopReason: string }
	| { type: "error"; error: unknown; aborted: boolean };

interface TrackedTool {
	snapshot: ToolCallSnapshot;
	mirrorName: MirrorToolName;
	dispatched: boolean;
	enteredExecute: boolean;
	settled: boolean;
	onUpdate?: AgentToolUpdateCallback<MirrorToolDetails>;
	resolveWaiter?: (result: AgentToolResult<MirrorToolDetails>) => void;
	waitPromise?: Promise<AgentToolResult<MirrorToolDetails>>;
	lastProgressSig?: string;
}

export interface ActiveTurnCallbacks {
	onUpdateSteps?: (status: string | undefined, input: unknown) => void;
	onFirstContent?: (nowMs: number) => void;
	onFirstText?: (nowMs: number) => void;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function cleanText(text: string): string {
	return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "");
}

function clipText(text: string, maxChars: number): { text: string; truncated: boolean } {
	if (text.length <= maxChars) return { text, truncated: false };
	return { text: `${text.slice(0, maxChars)}\n...[truncated ${text.length - maxChars} chars]`, truncated: true };
}

function normalizeToolStatus(raw: unknown, fallback: CanonicalToolStatus): CanonicalToolStatus {
	const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
	if (value === "pending") return "pending";
	if (value === "in_progress" || value === "running") return "in_progress";
	if (value === "completed" || value === "done" || value === "success") return "completed";
	if (value === "failed" || value === "error") return "failed";
	if (value === "cancelled" || value === "canceled" || value === "aborted") return "cancelled";
	return fallback;
}

function readStringField(obj: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
	if (!obj) return undefined;
	for (const key of keys) {
		const value = obj[key];
		if (typeof value === "string" && value.length > 0) return value;
	}
	return undefined;
}

function readNumberField(obj: Record<string, unknown> | undefined, keys: readonly string[]): number | undefined {
	if (!obj) return undefined;
	for (const key of keys) {
		const value = obj[key];
		if (typeof value === "number" && Number.isFinite(value)) return value;
	}
	return undefined;
}

export function extractNativeToolName(update: Record<string, unknown>): string | undefined {
	const direct = readStringField(update, ["name", "toolName"]);
	if (direct) return direct;
	const meta = asRecord(update._meta);
	const agyMeta = asRecord(meta?.antigravity);
	const metaName = readStringField(agyMeta, ["toolName", "tool", "name"]);
	if (metaName) return metaName;
	const title = readStringField(update, ["title"]);
	if (title && /^[a-z][a-z0-9_.-]{1,64}$/iu.test(title.trim())) return title.trim();
	return undefined;
}

export function isUpdateStepsCall(update: Record<string, unknown>, existingName?: string): boolean {
	const name = extractNativeToolName(update) ?? existingName;
	if (name === "update_steps") return true;
	const input = asRecord(update.rawInput);
	if (input && Array.isArray(input.steps) && update.kind !== "read" && update.kind !== "execute") {
		const first = asRecord(input.steps[0]);
		if (!first || (typeof first.title === "string" && typeof first.status === "string")) {
			return name === undefined || name === "update_steps";
		}
	}
	return false;
}

function extractLocations(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	const out: string[] = [];
	for (const item of raw) {
		if (typeof item === "string" && item.trim()) {
			out.push(item.trim());
			continue;
		}
		const rec = asRecord(item);
		if (rec && typeof rec.path === "string" && rec.path.trim()) {
			out.push(rec.path.trim());
		}
	}
	return out;
}

function extractContentBlocks(content: unknown): { texts: string[]; diffs: AcpDiffBlock[] } {
	const texts: string[] = [];
	const diffs: AcpDiffBlock[] = [];
	if (!Array.isArray(content)) return { texts, diffs };
	for (const item of content) {
		const rec = asRecord(item);
		if (!rec) continue;
		if (rec.type === "diff") {
			diffs.push({
				path: typeof rec.path === "string" && rec.path ? rec.path : "file",
				oldText: typeof rec.oldText === "string" ? rec.oldText : "",
				newText: typeof rec.newText === "string" ? rec.newText : "",
			});
			continue;
		}
		if (rec.type === "content") {
			const inner = asRecord(rec.content);
			if (inner?.type === "text" && typeof inner.text === "string") {
				texts.push(cleanText(inner.text));
			}
			continue;
		}
		if (rec.type === "text" && typeof rec.text === "string") {
			texts.push(cleanText(rec.text));
		}
	}
	return { texts, diffs };
}

export function mergeToolCallSnapshot(
	prev: ToolCallSnapshot | undefined,
	update: Record<string, unknown>,
): ToolCallSnapshot {
	const toolCallId = String(update.toolCallId ?? prev?.toolCallId ?? "");
	const detectedName = extractNativeToolName(update);
	const rawTitle = typeof update.title === "string" ? cleanText(update.title).trim() : "";
	const rawKind = typeof update.kind === "string" && update.kind.trim() ? update.kind.trim() : undefined;
	const hasLocations = Array.isArray(update.locations);
	const nextLocations = hasLocations ? extractLocations(update.locations) : [];

	const snapshot: ToolCallSnapshot = {
		toolCallId,
		nativeName: detectedName ?? prev?.nativeName,
		title: rawTitle || prev?.title || detectedName || "tool",
		kind: rawKind ?? prev?.kind,
		status: normalizeToolStatus(update.status, prev?.status ?? "pending"),
		rawInput: update.rawInput !== undefined ? update.rawInput : prev?.rawInput,
		rawOutput: prev?.rawOutput,
		outputSource: prev?.outputSource,
		locations: nextLocations.length > 0 ? nextLocations : (prev?.locations ?? []),
		textBlocks: prev?.textBlocks ?? [],
		diffBlocks: prev?.diffBlocks ?? [],
		hasExplicitContent: prev?.hasExplicitContent ?? false,
	};

	// ACP content arrays replace the snapshot's content list when present.
	if (update.content !== undefined) {
		if (update.content === null) {
			snapshot.textBlocks = [];
			snapshot.diffBlocks = [];
			snapshot.hasExplicitContent = true;
		} else if (Array.isArray(update.content)) {
			const extracted = extractContentBlocks(update.content);
			snapshot.textBlocks = extracted.texts;
			snapshot.diffBlocks = extracted.diffs;
			snapshot.hasExplicitContent = true;
		}
	}

	// Preserve native rawOutput provenance so late synthetic text updates never overwrite it.
	if (update.rawOutput !== undefined) {
		snapshot.rawOutput = update.rawOutput;
		snapshot.outputSource = "native";
	} else if (snapshot.outputSource !== "native" && update.content !== undefined) {
		const joined = snapshot.textBlocks.filter((t) => t.length > 0).join("\n");
		if (joined) {
			snapshot.rawOutput = joined;
			snapshot.outputSource = "synthetic";
		} else if (snapshot.outputSource === "synthetic") {
			snapshot.rawOutput = undefined;
			snapshot.outputSource = undefined;
		}
	}

	return snapshot;
}

export function classifyMirrorTool(snapshot: ToolCallSnapshot): MirrorToolName {
	const name = snapshot.nativeName;
	const input = asRecord(snapshot.rawInput);

	if (name === "run_command" || readStringField(input, ["CommandLine"]) !== undefined || snapshot.kind === "execute") {
		return "agy_bash";
	}
	if (
		name === "edit_file" ||
		input?.Target !== undefined ||
		Array.isArray(input?.Edits) ||
		snapshot.kind === "edit" ||
		snapshot.diffBlocks.length > 0
	) {
		return "agy_edit";
	}
	if (name === "write_file" || (readStringField(input, ["Path"]) !== undefined && typeof input?.Content === "string")) {
		return "agy_write";
	}
	if (name === "read_file" || snapshot.kind === "read") {
		return "agy_read";
	}
	if (name === "search_web" || snapshot.kind === "search" || readStringField(input, ["query"]) !== undefined) {
		return "agy_search";
	}
	return "agy_tool";
}

function splitLines(text: string): string[] {
	if (!text) return [];
	return text.replace(/\r\n/gu, "\n").split("\n");
}

function computeSimpleDiff(
	oldText: string,
	newText: string,
	filePath: string,
): { added: number; removed: number; preview: string } {
	const oldLines = splitLines(oldText);
	const newLines = splitLines(newText);

	let prefix = 0;
	while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
		prefix++;
	}

	let oldEnd = oldLines.length;
	let newEnd = newLines.length;
	while (oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
		oldEnd--;
		newEnd--;
	}

	const removedLines = oldLines.slice(prefix, oldEnd);
	const addedLines = newLines.slice(prefix, newEnd);
	const ctxBefore = oldLines.slice(Math.max(0, prefix - 2), prefix);
	const ctxAfter = oldLines.slice(oldEnd, Math.min(oldLines.length, oldEnd + 2));

	const out: string[] = [`--- ${filePath}`, `+++ ${filePath}`];
	if (removedLines.length > 0 || addedLines.length > 0) {
		out.push(`@@ -${prefix + 1},${removedLines.length} +${prefix + 1},${addedLines.length} @@`);
		for (const line of ctxBefore) out.push(` ${line}`);
		for (const line of removedLines) out.push(`-${line}`);
		for (const line of addedLines) out.push(`+${line}`);
		for (const line of ctxAfter) out.push(` ${line}`);
	}

	const limitedLines =
		out.length > MAX_DIFF_PREVIEW_LINES
			? [...out.slice(0, MAX_DIFF_PREVIEW_LINES), `... (+${out.length - MAX_DIFF_PREVIEW_LINES} more diff lines)`]
			: out;
	const clipped = clipText(limitedLines.join("\n"), MAX_DIFF_PREVIEW_CHARS);
	return { added: addedLines.length, removed: removedLines.length, preview: clipped.text };
}

function extractRawOutputTextAndExit(rawOutput: unknown): { text: string; exitCode?: number | null } {
	if (rawOutput === undefined || rawOutput === null) return { text: "" };
	if (typeof rawOutput === "string") return { text: cleanText(rawOutput) };
	const rec = asRecord(rawOutput);
	if (!rec) {
		try {
			return { text: JSON.stringify(rawOutput, null, 2) };
		} catch {
			return { text: String(rawOutput) };
		}
	}
	const exitCode =
		typeof rec.exit_code === "number"
			? rec.exit_code
			: rec.exit_code === null
				? null
				: typeof rec.exitCode === "number"
					? rec.exitCode
					: undefined;
	const text =
		readStringField(rec, ["output", "content", "text", "stdout"]) ??
		(typeof rec.stderr === "string" && rec.stderr ? rec.stderr : undefined);
	if (text !== undefined) {
		const combined =
			typeof rec.stderr === "string" && rec.stderr && rec.stderr !== text && rec.stdout === text
				? `${text}\n${rec.stderr}`
				: text;
		return { text: cleanText(combined), exitCode };
	}
	try {
		return { text: JSON.stringify(rawOutput, null, 2), exitCode };
	} catch {
		return { text: String(rawOutput), exitCode };
	}
}

export function buildMirrorToolArgs(snapshot: ToolCallSnapshot): MirrorToolArgs {
	const input = asRecord(snapshot.rawInput);
	const args: MirrorToolArgs = {
		toolCallId: snapshot.toolCallId,
		title: snapshot.title,
	};
	if (snapshot.nativeName) args.nativeName = snapshot.nativeName;
	const command = readStringField(input, ["CommandLine", "command"]);
	if (command) args.command = command;
	const filePath = readStringField(input, ["Path", "filePath", "path"]) ?? snapshot.locations[0];
	if (filePath) args.path = filePath;
	const startLine = readNumberField(input, ["StartLine", "startLine"]);
	if (startLine !== undefined) args.startLine = startLine;
	const endLine = readNumberField(input, ["EndLine", "endLine"]);
	if (endLine !== undefined) args.endLine = endLine;
	const query = readStringField(input, ["query", "Query"]);
	if (query) args.query = query;
	const mcpServer = readStringField(input, ["ServerName"]);
	if (mcpServer) args.mcpServer = mcpServer;
	const mcpTool = readStringField(input, ["ToolName"]);
	if (mcpTool) args.mcpTool = mcpTool;
	return args;
}

export function buildMirrorToolDetails(
	snapshot: ToolCallSnapshot,
	mirrorName: MirrorToolName,
	errorMessage?: string,
): MirrorToolDetails {
	const input = asRecord(snapshot.rawInput);
	const rawInfo = extractRawOutputTextAndExit(snapshot.rawOutput);
	const fallbackText = snapshot.textBlocks.filter(Boolean).join("\n");
	const fullText = rawInfo.text || fallbackText;
	const filePath = readStringField(input, ["Path", "filePath", "path"]) ?? snapshot.locations[0];

	const details: MirrorToolDetails = {
		toolCallId: snapshot.toolCallId,
		mirrorName,
		nativeName: snapshot.nativeName,
		title: snapshot.title,
		kind: snapshot.kind,
		status: snapshot.status,
		...(readStringField(input, ["CommandLine", "command"])
			? { command: readStringField(input, ["CommandLine", "command"]) }
			: {}),
		...(filePath ? { filePath } : {}),
		...(readNumberField(input, ["StartLine", "startLine"]) !== undefined
			? { startLine: readNumberField(input, ["StartLine", "startLine"]) }
			: {}),
		...(readNumberField(input, ["EndLine", "endLine"]) !== undefined
			? { endLine: readNumberField(input, ["EndLine", "endLine"]) }
			: {}),
		...(readStringField(input, ["query", "Query"]) ? { query: readStringField(input, ["query", "Query"]) } : {}),
		...(rawInfo.exitCode !== undefined ? { exitCode: rawInfo.exitCode } : {}),
		...(errorMessage ? { errorMessage } : {}),
	};

	if (mirrorName === "agy_write") {
		const content = typeof input?.Content === "string" ? input.Content : undefined;
		if (content !== undefined) {
			details.lineCount = content ? splitLines(content).length : 0;
			details.byteSize = Buffer.byteLength(content, "utf8");
		}
	}

	if (snapshot.diffBlocks.length > 0) {
		let totalAdded = 0;
		let totalRemoved = 0;
		const previews: string[] = [];
		for (const block of snapshot.diffBlocks) {
			const diff = computeSimpleDiff(block.oldText, block.newText, block.path);
			totalAdded += diff.added;
			totalRemoved += diff.removed;
			previews.push(diff.preview);
		}
		details.diffPath = snapshot.diffBlocks[0]?.path;
		details.diffAdded = totalAdded;
		details.diffRemoved = totalRemoved;
		details.diffPreview = clipText(previews.join("\n\n"), MAX_DIFF_PREVIEW_CHARS).text;
	} else if (
		mirrorName === "agy_edit" &&
		typeof input?.Target === "string" &&
		typeof input?.Replacement === "string"
	) {
		const diff = computeSimpleDiff(input.Target, input.Replacement, filePath ?? "file");
		details.diffPath = filePath ?? "file";
		details.diffAdded = diff.added;
		details.diffRemoved = diff.removed;
		details.diffPreview = diff.preview;
	}

	if (fullText) {
		const maxLen = snapshot.status === "in_progress" || snapshot.status === "pending" ? MAX_PROGRESS_CHARS : MAX_OUTPUT_CHARS;
		const clipped = clipText(fullText, maxLen);
		details.outputPreview = clipped.text;
		if (clipped.truncated) details.truncated = true;
	}

	return details;
}

export function buildMirrorToolResult(
	snapshot: ToolCallSnapshot,
	mirrorName: MirrorToolName,
	errorMessage?: string,
): AgentToolResult<MirrorToolDetails> {
	const details = buildMirrorToolDetails(snapshot, mirrorName, errorMessage);
	const parts: string[] = [];

	if (details.exitCode !== undefined && details.exitCode !== null) {
		parts.push(`exit code: ${details.exitCode}`);
	}
	if (details.diffPreview) {
		parts.push(
			`diff ${details.diffPath ?? details.filePath ?? "file"} (+${details.diffAdded ?? 0}/-${details.diffRemoved ?? 0})\n${details.diffPreview}`,
		);
	}
	if (details.lineCount !== undefined && details.mirrorName === "agy_write") {
		parts.push(`wrote ${details.filePath ?? "file"} (${details.lineCount} lines, ${details.byteSize ?? 0} bytes)`);
	}
	if (details.outputPreview) {
		parts.push(details.outputPreview);
	}
	if (errorMessage && !details.outputPreview) {
		parts.push(errorMessage);
	}
	if (parts.length === 0) {
		parts.push(
			snapshot.status === "completed"
				? `${details.title} (completed)`
				: snapshot.status === "cancelled"
					? `${details.title} (cancelled)`
					: snapshot.status === "failed"
						? `${details.title} (failed)`
						: `${details.title} (${snapshot.status})`,
		);
	}

	const isError =
		snapshot.status === "failed" ||
		snapshot.status === "cancelled" ||
		(details.exitCode !== undefined && details.exitCode !== null && details.exitCode !== 0 && snapshot.status === "completed");

	const result: AgentToolResult<MirrorToolDetails> = {
		content: [{ type: "text", text: parts.join("\n\n") }],
		details,
	};
	if (isError) {
		(result as AgentToolResult<MirrorToolDetails> & { isError?: boolean }).isError = true;
	}
	return result;
}

export function isTerminalToolStatus(status: CanonicalToolStatus): boolean {
	return status === "completed" || status === "failed" || status === "cancelled";
}

/**
 * Shared lookup from ACP `toolCallId` to its owning in-flight turn controller,
 * so Pi's mirror tool `execute()` always resolves against the exact active turn
 * even when multiple sessions run concurrently.
 */
export class MirrorToolRegistry {
	private readonly owners = new Map<string, ActiveTurnBridge>();

	register(toolCallId: string, owner: ActiveTurnBridge): void {
		this.owners.set(toolCallId, owner);
	}

	unregister(toolCallId: string, owner: ActiveTurnBridge): void {
		if (this.owners.get(toolCallId) === owner) {
			this.owners.delete(toolCallId);
		}
	}

	lookup(toolCallId: string): ActiveTurnBridge | undefined {
		return this.owners.get(toolCallId);
	}
}

export interface SubturnBatchItem {
	toolCallId: string;
	mirrorName: MirrorToolName;
	args: MirrorToolArgs;
}

export class ActiveTurnBridge {
	readonly sessionId: string;
	readonly turnStartMs: number;
	readonly promptAbortController = new AbortController();
	readonly queue: TurnQueueEvent[] = [];
	readonly tools = new Map<string, TrackedTool>();
	readonly batchWindowMs: number;

	promptStartMs?: number;
	firstContentAtMs?: number;
	firstTextAtMs?: number;
	latestContextUsed?: number;
	reportedThoughtTokens = 0;
	finalUsage?: Usage;
	usageReported = false;
	promptSettled = false;
	lastSeenDialogueLength = 0;
	cleanupPromise: Promise<void> = Promise.resolve();

	private wakeConsumer?: () => void;
	private aborted = false;
	private readonly registry: MirrorToolRegistry;
	private readonly callbacks: ActiveTurnCallbacks;
	private readonly onCancelAgy: () => void;

	constructor(options: {
		sessionId: string;
		turnStartMs: number;
		initialDialogueLength: number;
		registry: MirrorToolRegistry;
		callbacks?: ActiveTurnCallbacks;
		onCancelAgy: () => void;
		batchWindowMs?: number;
	}) {
		this.sessionId = options.sessionId;
		this.turnStartMs = options.turnStartMs;
		this.lastSeenDialogueLength = options.initialDialogueLength;
		this.registry = options.registry;
		this.callbacks = options.callbacks ?? {};
		this.onCancelAgy = options.onCancelAgy;
		this.batchWindowMs = options.batchWindowMs ?? DEFAULT_BATCH_WINDOW_MS;
	}

	get isAborted(): boolean {
		return this.aborted;
	}

	pushThinking(delta: string): void {
		if (!delta || this.promptSettled) return;
		if (this.firstContentAtMs === undefined) {
			this.firstContentAtMs = Date.now();
			this.callbacks.onFirstContent?.(this.firstContentAtMs);
		}
		this.enqueue({ type: "thinking", delta });
	}

	pushText(delta: string): void {
		if (!delta || this.promptSettled) return;
		const now = Date.now();
		if (this.firstContentAtMs === undefined) {
			this.firstContentAtMs = now;
			this.callbacks.onFirstContent?.(now);
		}
		if (this.firstTextAtMs === undefined) {
			this.firstTextAtMs = now;
			this.callbacks.onFirstText?.(now);
		}
		this.enqueue({ type: "text", delta });
	}

	handleToolUpdate(update: Record<string, unknown>): void {
		const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
		if (!toolCallId) return;
		const existing = this.tools.get(toolCallId);

		if (isUpdateStepsCall(update, existing?.snapshot.nativeName)) {
			const status = typeof update.status === "string" ? update.status : existing?.snapshot.status;
			const input = update.rawInput !== undefined ? update.rawInput : existing?.snapshot.rawInput;
			if (!existing) {
				// Store minimally so subsequent `tool_call_update` deltas inherit nativeName/rawInput.
				const snapshot = mergeToolCallSnapshot(undefined, { ...update, name: "update_steps" });
				this.tools.set(toolCallId, {
					snapshot,
					mirrorName: "agy_tool",
					dispatched: true,
					enteredExecute: false,
					settled: isTerminalToolStatus(snapshot.status),
				});
			} else {
				existing.snapshot = mergeToolCallSnapshot(existing.snapshot, update);
			}
			this.callbacks.onUpdateSteps?.(status, input);
			return;
		}

		if (!existing) {
			const snapshot = mergeToolCallSnapshot(undefined, update);
			const mirrorName = classifyMirrorTool(snapshot);
			const tracked: TrackedTool = {
				snapshot,
				mirrorName,
				dispatched: false,
				enteredExecute: false,
				settled: isTerminalToolStatus(snapshot.status),
			};
			this.tools.set(toolCallId, tracked);
			this.registry.register(toolCallId, this);
			if (this.firstContentAtMs === undefined) {
				this.firstContentAtMs = Date.now();
				this.callbacks.onFirstContent?.(this.firstContentAtMs);
			}
			this.enqueue({ type: "tool_call", toolCallId });
			if (tracked.settled) {
				this.resolveTracked(tracked);
			}
			return;
		}

		existing.snapshot = mergeToolCallSnapshot(existing.snapshot, update);
		existing.mirrorName = classifyMirrorTool(existing.snapshot);
		if (isTerminalToolStatus(existing.snapshot.status)) {
			existing.settled = true;
			this.resolveTracked(existing);
		} else {
			this.emitProgress(existing);
		}
	}

	completePrompt(stopReason: string, finalUsage: Usage | undefined, thoughtTokens: number): void {
		if (this.promptSettled) return;
		this.promptSettled = true;
		this.finalUsage = finalUsage;
		this.reportedThoughtTokens = thoughtTokens;
		const fallbackStatus: CanonicalToolStatus = stopReason === "cancelled" ? "cancelled" : "completed";
		this.settleRemainingTools(fallbackStatus);
		this.enqueue({ type: "done", stopReason });
	}

	failPrompt(error: unknown, aborted: boolean): void {
		if (this.promptSettled) return;
		this.promptSettled = true;
		if (aborted) this.aborted = true;
		const message = error instanceof Error ? error.message : String(error);
		this.settleRemainingTools(aborted ? "cancelled" : "failed", message);
		this.enqueue({ type: "error", error, aborted });
	}

	abort(error: Error): void {
		if (this.aborted) return;
		this.aborted = true;
		this.onCancelAgy();
		if (!this.promptAbortController.signal.aborted) {
			this.promptAbortController.abort(error);
		}
		this.settleRemainingTools("cancelled", error.message);
		if (!this.promptSettled) {
			this.promptSettled = true;
			this.enqueue({ type: "error", error, aborted: true });
		}
	}

	dispose(): void {
		for (const toolCallId of this.tools.keys()) {
			this.registry.unregister(toolCallId, this);
		}
		this.wakeConsumer = undefined;
	}

	getBatchItem(toolCallId: string): SubturnBatchItem | undefined {
		const tracked = this.tools.get(toolCallId);
		if (!tracked || tracked.dispatched) return undefined;
		tracked.dispatched = true;
		return {
			toolCallId,
			mirrorName: tracked.mirrorName,
			args: buildMirrorToolArgs(tracked.snapshot),
		};
	}

	async waitForToolResult(
		toolCallId: string,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<MirrorToolDetails> | undefined,
	): Promise<AgentToolResult<MirrorToolDetails>> {
		const tracked = this.tools.get(toolCallId);
		if (!tracked) {
			return {
				content: [{ type: "text", text: `Tool call ${toolCallId} is no longer tracked.` }],
				details: {
					toolCallId,
					mirrorName: "agy_tool",
					title: toolCallId,
					status: "failed",
					errorMessage: "Unknown active tool call",
				},
			};
		}

		tracked.enteredExecute = true;
		tracked.onUpdate = onUpdate;

		if (tracked.settled) {
			return buildMirrorToolResult(tracked.snapshot, tracked.mirrorName);
		}

		this.emitProgress(tracked);

		if (!tracked.waitPromise) {
			tracked.waitPromise = new Promise<AgentToolResult<MirrorToolDetails>>((resolve) => {
				tracked.resolveWaiter = resolve;
			});
		}

		if (signal?.aborted) {
			this.abort(makeAbortError());
			return tracked.waitPromise;
		}

		if (!signal) {
			return tracked.waitPromise;
		}

		return await new Promise<AgentToolResult<MirrorToolDetails>>((resolve) => {
			let done = false;
			const onAbort = () => {
				if (done) return;
				done = true;
				this.abort(makeAbortError());
				resolve(buildMirrorToolResult({ ...tracked.snapshot, status: "cancelled" }, tracked.mirrorName, "Request aborted"));
			};
			signal.addEventListener("abort", onAbort, { once: true });
			void tracked.waitPromise!.then((result) => {
				if (done) return;
				done = true;
				signal.removeEventListener("abort", onAbort);
				resolve(result);
			});
		});
	}

	/**
	 * Drain events for one Pi `streamSimple()` sub-turn.
	 * Returns `"toolUse"` when a batch of tool calls is flushed, `"done"` when the
	 * final sub-turn finishes cleanly, or `"error"` when the turn fails/aborts.
	 */
	async drainSubturn(handlers: {
		onThinking: (delta: string) => void;
		onText: (delta: string) => void;
		onToolBatch: (items: SubturnBatchItem[]) => void;
		signal?: AbortSignal;
	}): Promise<{ kind: "toolUse" } | { kind: "done"; stopReason: string } | { kind: "error"; error: unknown; aborted: boolean }> {
		const batch: SubturnBatchItem[] = [];
		let batchDeadlineMs: number | undefined;

		const flushBatch = () => {
			const toSend = batch.splice(0, batch.length);
			batchDeadlineMs = undefined;
			handlers.onToolBatch(toSend);
			return { kind: "toolUse" as const };
		};

		while (true) {
			if (handlers.signal?.aborted && !this.aborted) {
				this.abort(makeAbortError());
			}

			if (this.queue.length === 0) {
				if (batch.length > 0 && batchDeadlineMs !== undefined) {
					const remaining = batchDeadlineMs - Date.now();
					if (remaining <= 0) {
						return flushBatch();
					}
					await this.waitForEventOrTimeout(remaining, handlers.signal);
					continue;
				}
				await this.waitForEventOrTimeout(undefined, handlers.signal);
				continue;
			}

			const ev = this.queue.shift()!;
			if (ev.type === "thinking") {
				if (batch.length > 0) {
					this.queue.unshift(ev);
					return flushBatch();
				}
				handlers.onThinking(ev.delta);
				continue;
			}
			if (ev.type === "text") {
				if (batch.length > 0) {
					this.queue.unshift(ev);
					return flushBatch();
				}
				handlers.onText(ev.delta);
				continue;
			}
			if (ev.type === "tool_call") {
				const item = this.getBatchItem(ev.toolCallId);
				if (!item) continue;
				batch.push(item);
				if (batchDeadlineMs === undefined) {
					batchDeadlineMs = Date.now() + this.batchWindowMs;
				}
				if (batch.length >= MAX_BATCH_SIZE) {
					return flushBatch();
				}
				continue;
			}
			if (ev.type === "done") {
				if (batch.length > 0) {
					this.queue.unshift(ev);
					return flushBatch();
				}
				return { kind: "done", stopReason: ev.stopReason };
			}
			if (ev.type === "error") {
				// Never emit a new tool batch for an already failed or cancelled turn.
				batch.length = 0;
				batchDeadlineMs = undefined;
				return { kind: "error", error: ev.error, aborted: ev.aborted };
			}
		}
	}

	private enqueue(ev: TurnQueueEvent): void {
		this.queue.push(ev);
		this.wake();
	}

	private wake(): void {
		const cb = this.wakeConsumer;
		if (cb) {
			this.wakeConsumer = undefined;
			cb();
		}
	}

	private waitForEventOrTimeout(timeoutMs: number | undefined, signal: AbortSignal | undefined): Promise<void> {
		if (this.queue.length > 0) return Promise.resolve();
		return new Promise<void>((resolve) => {
			let finished = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const finish = () => {
				if (finished) return;
				finished = true;
				if (timer) clearTimeout(timer);
				if (signal) signal.removeEventListener("abort", onAbort);
				if (this.wakeConsumer === finish) this.wakeConsumer = undefined;
				resolve();
			};
			const onAbort = () => {
				this.abort(makeAbortError());
				finish();
			};
			this.wakeConsumer = finish;
			if (timeoutMs !== undefined) {
				timer = setTimeout(finish, Math.max(0, timeoutMs));
				timer.unref?.();
			}
			if (signal) {
				if (signal.aborted) {
					onAbort();
					return;
				}
				signal.addEventListener("abort", onAbort, { once: true });
			}
		});
	}

	private emitProgress(tracked: TrackedTool): void {
		if (!tracked.onUpdate || tracked.settled) return;
		const partial = buildMirrorToolResult(tracked.snapshot, tracked.mirrorName);
		const sig = JSON.stringify([
			partial.details.status,
			partial.details.outputPreview?.length ?? 0,
			partial.details.outputPreview?.slice(-80) ?? "",
			partial.details.diffPreview?.length ?? 0,
		]);
		if (sig === tracked.lastProgressSig) return;
		tracked.lastProgressSig = sig;
		tracked.onUpdate(partial);
	}

	private resolveTracked(tracked: TrackedTool, errorMessage?: string): void {
		if (!tracked.resolveWaiter) return;
		const resolve = tracked.resolveWaiter;
		tracked.resolveWaiter = undefined;
		tracked.onUpdate = undefined;
		resolve(buildMirrorToolResult(tracked.snapshot, tracked.mirrorName, errorMessage));
	}

	private settleRemainingTools(fallbackStatus: CanonicalToolStatus, errorMessage?: string): void {
		for (const tracked of this.tools.values()) {
			if (tracked.settled) continue;
			tracked.settled = true;
			tracked.snapshot = { ...tracked.snapshot, status: fallbackStatus };
			this.resolveTracked(tracked, errorMessage);
		}
	}
}

export function hasTrailingNewUserMessage(dialogue: readonly Message[], seenLength: number): boolean {
	if (dialogue.length <= seenLength) return false;
	for (let i = seenLength; i < dialogue.length; i++) {
		if (dialogue[i]?.role === "user") return true;
	}
	return false;
}

function makeAbortError(): Error {
	const err = new Error("Request aborted");
	err.name = "AbortError";
	return err;
}

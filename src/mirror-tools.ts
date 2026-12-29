import type { AgentToolResult, ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import {
	MIRROR_TOOL_NAMES,
	MIRROR_TOOL_SET,
	type MirrorToolDetails,
	type MirrorToolName,
	type MirrorToolRegistry,
} from "./tool-bridge.js";

const MirrorParamsSchema = Type.Object(
	{
		toolCallId: Type.String(),
		title: Type.String(),
		nativeName: Type.Optional(Type.String()),
		command: Type.Optional(Type.String()),
		path: Type.Optional(Type.String()),
		startLine: Type.Optional(Type.Number()),
		endLine: Type.Optional(Type.Number()),
		query: Type.Optional(Type.String()),
		mcpServer: Type.Optional(Type.String()),
		mcpTool: Type.Optional(Type.String()),
	},
	{ additionalProperties: true },
);

type MirrorParams = Static<typeof MirrorParamsSchema>;

function normalizeMirrorArgs(raw: unknown): MirrorParams {
	const rec =
		raw !== null && typeof raw === "object" && !Array.isArray(raw)
			? (raw as Record<string, unknown>)
			: {};
	const out: MirrorParams = {
		toolCallId: typeof rec.toolCallId === "string" ? rec.toolCallId : String(rec.toolCallId ?? ""),
		title: typeof rec.title === "string" ? rec.title : "tool",
	};
	if (typeof rec.nativeName === "string") out.nativeName = rec.nativeName;
	if (typeof rec.command === "string") out.command = rec.command;
	if (typeof rec.path === "string") out.path = rec.path;
	if (typeof rec.startLine === "number" && Number.isFinite(rec.startLine)) out.startLine = rec.startLine;
	if (typeof rec.endLine === "number" && Number.isFinite(rec.endLine)) out.endLine = rec.endLine;
	if (typeof rec.query === "string") out.query = rec.query;
	if (typeof rec.mcpServer === "string") out.mcpServer = rec.mcpServer;
	if (typeof rec.mcpTool === "string") out.mcpTool = rec.mcpTool;
	return out;
}

const TOOL_LABELS: Record<MirrorToolName, string> = {
	agy_read: "Read",
	agy_edit: "Edit",
	agy_write: "Write",
	agy_bash: "Shell",
	agy_search: "Search",
	agy_tool: "Tool",
};

const TOOL_DESCRIPTIONS: Record<MirrorToolName, string> = {
	agy_read: "Display mirror for an official Antigravity file read call.",
	agy_edit: "Display mirror for an official Antigravity file edit call.",
	agy_write: "Display mirror for an official Antigravity file write call.",
	agy_bash: "Display mirror for an official Antigravity shell command call.",
	agy_search: "Display mirror for an official Antigravity search call.",
	agy_tool: "Display mirror for an official Antigravity tool or MCP call.",
};

function shortLine(text: string, max = 140): string {
	const single = text.replace(/\s+/gu, " ").trim();
	if (single.length <= max) return single;
	return `${single.slice(0, max - 1)}…`;
}

function previewLines(text: string, maxLines: number): { shown: string[]; remaining: number } {
	const lines = text.replace(/\r\n/gu, "\n").split("\n");
	if (lines.length <= maxLines) return { shown: lines, remaining: 0 };
	return { shown: lines.slice(0, maxLines), remaining: lines.length - maxLines };
}

function formatCallHeader(name: MirrorToolName, args: MirrorParams): string {
	switch (name) {
		case "agy_bash":
			return args.command ? `$ ${shortLine(args.command, 160)}` : shortLine(args.title, 160);
		case "agy_read": {
			const range =
				args.startLine !== undefined
					? args.endLine !== undefined
						? `:${args.startLine}-${args.endLine}`
						: `:${args.startLine}`
					: "";
			return args.path ? `${args.path}${range}` : shortLine(args.title, 160);
		}
		case "agy_edit":
		case "agy_write":
			return args.path ? args.path : shortLine(args.title, 160);
		case "agy_search":
			return args.query ? `"${shortLine(args.query, 120)}"` : shortLine(args.title, 160);
		case "agy_tool":
		default:
			if (args.mcpServer && args.mcpTool) return `${args.mcpServer}.${args.mcpTool}`;
			return shortLine(args.title || args.nativeName || "tool", 160);
	}
}

function createMirrorToolDefinition(
	name: MirrorToolName,
	registry: MirrorToolRegistry,
): ToolDefinition<typeof MirrorParamsSchema, MirrorToolDetails> {
	const readOnly = name === "agy_read" || name === "agy_search";
	return {
		name,
		label: `agy ${TOOL_LABELS[name]}`,
		description: TOOL_DESCRIPTIONS[name],
		parameters: MirrorParamsSchema,
		exposure: "direct",
		defaultActive: false,
		executionMode: "parallel",
		annotations: {
			readOnlyHint: readOnly,
			destructiveHint: !readOnly,
			idempotentHint: readOnly,
			openWorldHint: name === "agy_search" || name === "agy_bash" || name === "agy_tool",
		},
		prepareArguments: normalizeMirrorArgs,
		async execute(toolCallId, params, signal, onUpdate): Promise<AgentToolResult<MirrorToolDetails>> {
			const targetId = params.toolCallId || toolCallId;
			const owner = registry.lookup(targetId);
			if (!owner) {
				return {
					content: [{ type: "text", text: `${params.title} (no active Antigravity turn)` }],
					details: {
						toolCallId: targetId,
						mirrorName: name,
						title: params.title,
						status: "failed",
						errorMessage: "No active Antigravity turn owns this tool call",
					},
				};
			}
			return await owner.waitForToolResult(targetId, signal, onUpdate);
		},
		renderCall(args, theme, context) {
			const comp = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const prefix = theme.fg("toolTitle", theme.bold(`agy:${TOOL_LABELS[name].toLowerCase()} `));
			const body = theme.fg("muted", formatCallHeader(name, args));
			comp.setText(`${prefix}${body}`);
			return comp;
		},
		renderResult(result, { expanded, isPartial }, theme, context) {
			const comp = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const d = result.details;

			if (isPartial) {
				const lines: string[] = [theme.fg("warning", "… running")];
				if (d?.outputPreview) {
					const { shown, remaining } = previewLines(d.outputPreview, expanded ? 30 : 4);
					for (const line of shown) lines.push(theme.fg("dim", line));
					if (remaining > 0) lines.push(theme.fg("dim", `… (+${remaining} more lines)`));
				}
				comp.setText(lines.join("\n"));
				return comp;
			}

			const failed =
				d?.status === "failed" ||
				d?.status === "cancelled" ||
				(d?.exitCode !== undefined && d.exitCode !== null && d.exitCode !== 0);

			const badge =
				d?.status === "cancelled"
					? theme.fg("warning", "✕ cancelled")
					: failed
						? theme.fg("error", d?.exitCode !== undefined && d.exitCode !== null ? `✕ exit ${d.exitCode}` : "✕ failed")
						: d?.exitCode !== undefined && d.exitCode !== null
							? theme.fg("success", `✓ exit ${d.exitCode}`)
							: theme.fg("success", "✓ done");

			const summaryParts: string[] = [badge];
			if (d?.diffAdded !== undefined || d?.diffRemoved !== undefined) {
				summaryParts.push(theme.fg("dim", `+${d.diffAdded ?? 0}/-${d.diffRemoved ?? 0}`));
			}
			if (d?.lineCount !== undefined && name === "agy_write") {
				summaryParts.push(theme.fg("dim", `${d.lineCount} lines`));
			}
			if (context.durationMs !== undefined) {
				summaryParts.push(theme.fg("dim", `${context.durationMs}ms`));
			}

			const detailBody = d?.diffPreview || d?.outputPreview || d?.errorMessage || "";
			if (!expanded && detailBody) {
				summaryParts.push(theme.fg("dim", `(${context.keyHint("app.tools.expand", "to expand")})`));
			}

			const out: string[] = [summaryParts.join("  ")];
			if (detailBody) {
				const { shown, remaining } = previewLines(detailBody, expanded ? 200 : name === "agy_edit" ? 8 : 4);
				for (const line of shown) {
					if (d?.diffPreview && line.startsWith("+") && !line.startsWith("+++")) {
						out.push(theme.fg("success", line));
					} else if (d?.diffPreview && line.startsWith("-") && !line.startsWith("---")) {
						out.push(theme.fg("error", line));
					} else {
						out.push(theme.fg("dim", line));
					}
				}
				if (remaining > 0) {
					out.push(
						theme.fg(
							"dim",
							expanded
								? `… (+${remaining} more lines)`
								: `… (+${remaining} more lines, ${context.keyHint("app.tools.expand", "to expand")})`,
						),
					);
				}
			}
			comp.setText(out.join("\n"));
			return comp;
		},
	};
}

export function registerMirrorTools(pi: ExtensionAPI, registry: MirrorToolRegistry): void {
	for (const name of MIRROR_TOOL_NAMES) {
		pi.registerTool(createMirrorToolDefinition(name, registry));
	}
}

/**
 * Enable mirror tools only while the active model belongs to provider `agy`
 * and tool display mode is `native`. Switching to any other provider strips
 * only `MIRROR_TOOL_NAMES`, leaving all other tools intact.
 */
export function syncMirrorTools(
	pi: ExtensionAPI,
	providerId: string | undefined,
	nativeMode: boolean,
): void {
	const shouldEnable = providerId === "agy" && nativeMode;
	const active = pi.getActiveTools();
	if (shouldEnable) {
		const missing = MIRROR_TOOL_NAMES.some((name) => !active.includes(name));
		if (missing) {
			pi.setActiveTools([...new Set([...active, ...MIRROR_TOOL_NAMES])]);
		}
		return;
	}
	const filtered = active.filter((name) => !MIRROR_TOOL_SET.has(name));
	if (filtered.length !== active.length) {
		pi.setActiveTools(filtered);
	}
}

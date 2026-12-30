import {
	createBashTool,
	createEditTool,
	createReadTool,
	createWriteTool,
	type AgentToolResult,
	type ExtensionAPI,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import type { PaseoToolExecutor } from "./paseo-mcp-bridge.js";
import {
	BUILTIN_WRAPPED_TOOL_NAMES,
	EXTRA_MIRROR_TOOL_NAMES,
	EXTRA_MIRROR_TOOL_SET,
	type ExtraMirrorToolName,
	type MirrorToolDetails,
	type MirrorToolRegistry,
} from "./tool-bridge.js";

export type McpExecutorAttacher = (executor: PaseoToolExecutor) => () => void;

const ExtraMirrorParamsSchema = Type.Object(
	{
		toolCallId: Type.String(),
		title: Type.String(),
		nativeName: Type.Optional(Type.String()),
		query: Type.Optional(Type.String()),
		mcpServer: Type.Optional(Type.String()),
		mcpTool: Type.Optional(Type.String()),
		role: Type.Optional(Type.String()),
		summary: Type.Optional(Type.String()),
	},
	{ additionalProperties: true },
);

type ExtraMirrorParams = Static<typeof ExtraMirrorParamsSchema>;

function normalizeExtraMirrorArgs(raw: unknown): ExtraMirrorParams {
	const rec =
		raw !== null && typeof raw === "object" && !Array.isArray(raw)
			? (raw as Record<string, unknown>)
			: {};
	const out: ExtraMirrorParams = {
		toolCallId: typeof rec.toolCallId === "string" ? rec.toolCallId : String(rec.toolCallId ?? ""),
		title: typeof rec.title === "string" ? rec.title : "tool",
	};
	if (typeof rec.nativeName === "string") out.nativeName = rec.nativeName;
	if (typeof rec.query === "string") out.query = rec.query;
	if (typeof rec.mcpServer === "string") out.mcpServer = rec.mcpServer;
	if (typeof rec.mcpTool === "string") out.mcpTool = rec.mcpTool;
	if (typeof rec.role === "string") out.role = rec.role;
	if (typeof rec.summary === "string") out.summary = rec.summary;
	return out;
}

const EXTRA_TOOL_LABELS: Record<ExtraMirrorToolName, string> = {
	agy_search: "Search",
	agy_tool: "Tool",
};

const EXTRA_TOOL_DESCRIPTIONS: Record<ExtraMirrorToolName, string> = {
	agy_search: "Display mirror for an official Antigravity web search call.",
	agy_tool: "Display mirror for an official Antigravity MCP or specialized tool call.",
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

function formatExtraCallHeader(name: ExtraMirrorToolName, args: ExtraMirrorParams): string {
	if (name === "agy_search") {
		return args.query ? `"${shortLine(args.query, 120)}"` : shortLine(args.title, 160);
	}
	if (args.mcpServer && args.mcpTool) {
		return args.summary
			? `${args.mcpServer}.${args.mcpTool} ${shortLine(args.summary, 100)}`
			: `${args.mcpServer}.${args.mcpTool}`;
	}
	if (args.role) {
		return args.summary
			? `${args.role} · ${shortLine(args.summary, 100)}`
			: `${args.role} (${args.nativeName ?? args.title})`;
	}
	return shortLine(args.title || args.nativeName || "tool", 160);
}

function createExtraMirrorToolDefinition(
	name: ExtraMirrorToolName,
	registry: MirrorToolRegistry,
	attachMcpExecutor?: McpExecutorAttacher,
): ToolDefinition<typeof ExtraMirrorParamsSchema, MirrorToolDetails> {
	const readOnly = name === "agy_search";
	return {
		name,
		label: `agy ${EXTRA_TOOL_LABELS[name]}`,
		description: EXTRA_TOOL_DESCRIPTIONS[name],
		parameters: ExtraMirrorParamsSchema,
		exposure: "direct",
		defaultActive: false,
		executionMode: "parallel",
		annotations: {
			readOnlyHint: readOnly,
			destructiveHint: !readOnly,
			idempotentHint: readOnly,
			openWorldHint: true,
		},
		prepareArguments: normalizeExtraMirrorArgs,
		async execute(toolCallId, params, signal, onUpdate, ctx): Promise<AgentToolResult<MirrorToolDetails>> {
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
			const releaseMcp =
				name === "agy_tool" && attachMcpExecutor && typeof ctx?.executeTool === "function"
					? attachMcpExecutor((toolName, args, callSignal) =>
							ctx.executeTool(toolName, args, { signal: callSignal ?? signal }),
						)
					: undefined;
			try {
				return (await owner.waitForToolResult(targetId, signal, onUpdate)) as AgentToolResult<MirrorToolDetails>;
			} finally {
				releaseMcp?.();
			}
		},
		renderCall(args, theme, context) {
			const comp = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const prefix = theme.fg("toolTitle", theme.bold(`agy:${EXTRA_TOOL_LABELS[name].toLowerCase()} `));
			const body = theme.fg("muted", formatExtraCallHeader(name, args));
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
						: theme.fg("success", "✓ done");

			const summaryParts: string[] = [badge];
			if (context.durationMs !== undefined) {
				summaryParts.push(theme.fg("dim", `${context.durationMs}ms`));
			}

			const detailBody = d?.diffPreview || d?.outputPreview || d?.errorMessage || "";
			if (!expanded && detailBody) {
				summaryParts.push(theme.fg("dim", `(${context.keyHint("app.tools.expand", "to expand")})`));
			}

			const out: string[] = [summaryParts.join("  ")];
			if (detailBody) {
				const { shown, remaining } = previewLines(detailBody, expanded ? 200 : 4);
				for (const line of shown) out.push(theme.fg("dim", line));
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

/**
 * Wrap Pi's 4 core built-in tools (`read`, `bash`, `edit`, `write`) so that:
 * - Active `agy` ACP tool calls resolve through `MirrorToolRegistry` without executing locally,
 *   while emitting standard Pi tool names/arguments/results that Paseo recognizes natively
 *   (`read`, `shell`, `edit`, `write`) — restoring Paseo `better-paseo` standard-view cards & reasoning.
 * - Any non-`agy` call delegates 100% unchanged to Pi's genuine local built-in tool for `ctx.cwd`,
 *   preserving prompt snippets, guidelines, schemas, and built-in TUI renderers.
 */
function registerWrappedBuiltinTools(pi: ExtensionAPI, registry: MirrorToolRegistry): void {
	const initialCwd = process.cwd();
	const readBase = createReadTool(initialCwd);
	const bashBase = createBashTool(initialCwd);
	const editBase = createEditTool(initialCwd);
	const writeBase = createWriteTool(initialCwd);

	const readCache = new Map<string, ReturnType<typeof createReadTool>>([[initialCwd, readBase]]);
	const bashCache = new Map<string, ReturnType<typeof createBashTool>>([[initialCwd, bashBase]]);
	const editCache = new Map<string, ReturnType<typeof createEditTool>>([[initialCwd, editBase]]);
	const writeCache = new Map<string, ReturnType<typeof createWriteTool>>([[initialCwd, writeBase]]);

	const getLocalRead = (cwd: string) => {
		let inst = readCache.get(cwd);
		if (!inst) {
			inst = createReadTool(cwd);
			readCache.set(cwd, inst);
		}
		return inst;
	};
	const getLocalBash = (cwd: string) => {
		let inst = bashCache.get(cwd);
		if (!inst) {
			inst = createBashTool(cwd);
			bashCache.set(cwd, inst);
		}
		return inst;
	};
	const getLocalEdit = (cwd: string) => {
		let inst = editCache.get(cwd);
		if (!inst) {
			inst = createEditTool(cwd);
			editCache.set(cwd, inst);
		}
		return inst;
	};
	const getLocalWrite = (cwd: string) => {
		let inst = writeCache.get(cwd);
		if (!inst) {
			inst = createWriteTool(cwd);
			writeCache.set(cwd, inst);
		}
		return inst;
	};

	pi.registerTool({
		name: readBase.name,
		label: readBase.label,
		description: readBase.description,
		promptSnippet: "Read file contents",
		promptGuidelines: ["Use read to examine files instead of cat or sed."],
		parameters: readBase.parameters,
		outputSchema: readBase.outputSchema,
		constrainedSampling: readBase.constrainedSampling,
		prepareArguments: readBase.prepareArguments,
		executionMode: readBase.executionMode,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const owner = registry.lookup(toolCallId);
			if (owner) {
				return (await owner.waitForToolResult(toolCallId, signal, onUpdate)) as any;
			}
			return await getLocalRead(ctx?.cwd || initialCwd).execute(toolCallId, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		name: bashBase.name,
		label: bashBase.label,
		description: bashBase.description,
		promptSnippet: bashBase.promptSnippet ?? "Execute bash commands (ls, grep, find, etc.)",
		promptGuidelines: bashBase.promptGuidelines ?? [
			"You can inspect PI_* environment variables for current model and session details.",
		],
		parameters: bashBase.parameters,
		outputSchema: bashBase.outputSchema,
		constrainedSampling: bashBase.constrainedSampling,
		prepareArguments: bashBase.prepareArguments,
		executionMode: bashBase.executionMode,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const owner = registry.lookup(toolCallId);
			if (owner) {
				return (await owner.waitForToolResult(toolCallId, signal, onUpdate)) as any;
			}
			return await getLocalBash(ctx?.cwd || initialCwd).execute(toolCallId, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		name: editBase.name,
		label: editBase.label,
		description: editBase.description,
		promptSnippet: "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
		promptGuidelines: [
			"Use edit for targeted changes. Batch changes to one file in a single call.",
			"Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.",
		],
		parameters: editBase.parameters,
		outputSchema: editBase.outputSchema,
		constrainedSampling: editBase.constrainedSampling,
		prepareArguments: editBase.prepareArguments,
		executionMode: editBase.executionMode,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const owner = registry.lookup(toolCallId);
			if (owner) {
				return (await owner.waitForToolResult(toolCallId, signal, onUpdate)) as any;
			}
			return await getLocalEdit(ctx?.cwd || initialCwd).execute(toolCallId, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		name: writeBase.name,
		label: writeBase.label,
		description: writeBase.description,
		promptSnippet: "Create or overwrite files",
		promptGuidelines: ["Use write only for new files or complete rewrites."],
		parameters: writeBase.parameters,
		outputSchema: writeBase.outputSchema,
		constrainedSampling: writeBase.constrainedSampling,
		prepareArguments: writeBase.prepareArguments,
		executionMode: writeBase.executionMode,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const owner = registry.lookup(toolCallId);
			if (owner) {
				return (await owner.waitForToolResult(toolCallId, signal, onUpdate)) as any;
			}
			return await getLocalWrite(ctx?.cwd || initialCwd).execute(toolCallId, params, signal, onUpdate);
		},
	});

	// Avoid Pi's built-in `edit` preview reading disk after `agy` already mutated the file.
	if (typeof pi.registerToolRenderer === "function") {
		pi.registerToolRenderer((toolName, next) => {
			if (toolName !== "edit") return next();
			const builtin = next();
			if (!builtin) return undefined;
			return {
				renderShell: builtin.renderShell,
				renderCall(args, theme, context) {
					if (!registry.isAgyEditCall(context.toolCallId)) {
						return builtin.renderCall ? builtin.renderCall(args, theme, context) : new Text("", 0, 0);
					}
					const padX = context.outputPad ?? 1;
					const bgKey = context.isError ? "toolErrorBg" : context.executionStarted ? "toolSuccessBg" : "toolPendingBg";
					const box = new Box(padX, 1, (text) => theme.bg(bgKey, text));
					const filePath = typeof args?.path === "string" ? args.path : "file";
					box.addChild(new Text(`${theme.fg("toolTitle", theme.bold("edit "))}${theme.fg("muted", filePath)}`, 0, 0));
					return box;
				},
				renderResult(result, options, theme, context) {
					if (!registry.isAgyEditCall(context.toolCallId)) {
						return builtin.renderResult ? builtin.renderResult(result, options, theme, context) : new Text("", 0, 0);
					}
					const padX = context.outputPad ?? 1;
					const bgKey = context.isError ? "toolErrorBg" : options.isPartial ? "toolPendingBg" : "toolSuccessBg";
					const box = new Box(padX, 0, (text) => theme.bg(bgKey, text));
					if (options.isPartial) {
						box.addChild(new Text(theme.fg("warning", "… editing"), 0, 0));
						return box;
					}
					const diff = typeof (result.details as { diff?: unknown } | undefined)?.diff === "string"
						? (result.details as { diff: string }).diff
						: "";
					const text = result.content.find((c) => c.type === "text")?.text ?? "done";
					if (context.isError) {
						box.addChild(new Text(theme.fg("error", text), 0, 0));
						return box;
					}
					const out: string[] = [theme.fg("success", `✓ ${text}`)];
					if (diff) {
						const { shown, remaining } = previewLines(diff, options.expanded ? 200 : 12);
						for (const line of shown) {
							if (line.startsWith("+")) out.push(theme.fg("success", line));
							else if (line.startsWith("-")) out.push(theme.fg("error", line));
							else out.push(theme.fg("dim", line));
						}
						if (remaining > 0) {
							out.push(
								theme.fg(
									"dim",
									options.expanded
										? `… (+${remaining} more lines)`
										: `… (+${remaining} more lines, ${context.keyHint("app.tools.expand", "to expand")})`,
								),
							);
						}
					}
					box.addChild(new Text(out.join("\n"), 0, 0));
					return box;
				},
			};
		});
	}
}

export function registerMirrorTools(
	pi: ExtensionAPI,
	registry: MirrorToolRegistry,
	attachMcpExecutor?: McpExecutorAttacher,
): void {
	registerWrappedBuiltinTools(pi, registry);
	for (const name of EXTRA_MIRROR_TOOL_NAMES) {
		pi.registerTool(createExtraMirrorToolDefinition(name, registry, attachMcpExecutor));
	}
}

/**
 * Tracks any built-in tool (`read`/`edit`/`write`/`bash`) that had to be temporarily
 * enabled for `agy` native mode (e.g. when the user launched Pi with `--tools read`),
 * so switching away from `agy` restores the user's exact prior active tool list.
 */
export class MirrorToolActivator {
	private temporarilyAddedBuiltins = new Set<string>();

	sync(
		pi: ExtensionAPI,
		providerId: string | undefined,
		nativeMode: boolean,
		selectedTools?: string[],
	): void {
		const shouldEnable = providerId === "agy" && nativeMode;
		const active = pi.getActiveTools();

		if (shouldEnable) {
			const activeSet = new Set(active);
			const toAdd: string[] = [];
			for (const builtin of BUILTIN_WRAPPED_TOOL_NAMES) {
				if (!activeSet.has(builtin)) {
					this.temporarilyAddedBuiltins.add(builtin);
					toAdd.push(builtin);
				}
			}
			for (const extra of EXTRA_MIRROR_TOOL_NAMES) {
				if (!activeSet.has(extra)) toAdd.push(extra);
			}
			if (toAdd.length > 0) {
				pi.setActiveTools([...active, ...toAdd]);
			}
			if (selectedTools) {
				for (const name of [...BUILTIN_WRAPPED_TOOL_NAMES, ...EXTRA_MIRROR_TOOL_NAMES]) {
					if (!selectedTools.includes(name)) selectedTools.push(name);
				}
			}
			return;
		}

		const toRemove = new Set<string>([...EXTRA_MIRROR_TOOL_SET, ...this.temporarilyAddedBuiltins]);
		this.temporarilyAddedBuiltins.clear();
		const filtered = active.filter((name) => !toRemove.has(name));
		if (filtered.length !== active.length) {
			pi.setActiveTools(filtered);
		}
		if (selectedTools) {
			for (let i = selectedTools.length - 1; i >= 0; i--) {
				if (toRemove.has(selectedTools[i]!)) {
					selectedTools.splice(i, 1);
				}
			}
		}
	}
}

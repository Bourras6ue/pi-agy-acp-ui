import type { Message } from "@earendil-works/pi-ai";

/**
 * Allowlist of Pi `system.sections` keys that belong to the surrounding host
 * (for example Paseo's `genui` inline UI reference) rather than Pi's own
 * coding-agent prompt, tool declarations, rules, skills, or workspace context.
 */
export const DEFAULT_ALLOWED_SYSTEM_SECTIONS = ["paseo_system_prompt"] as const;

function systemMessageText(content: Message["content"]): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		}
	}
	return parts.join("\n");
}

function escapeRegExp(literal: string): string {
	return literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Extract the latest self-delimiting `<sectionName>...</sectionName>` block from
 * a flattened system prompt string. Pi collapses structured `sections` into plain
 * `content` whenever any extension returns `{ systemPrompt }` from `before_agent_start`.
 */
export function extractTaggedSectionFromText(text: string, sectionName: string): string | undefined {
	if (!text || !sectionName) return undefined;
	const escaped = escapeRegExp(sectionName);
	const re = new RegExp(`<${escaped}>[\\s\\S]*?<\\/${escaped}>`, "gu");
	let lastMatch: string | undefined;
	for (const match of text.matchAll(re)) {
		const candidate = match[0]?.trim();
		if (candidate) lastMatch = candidate;
	}
	return lastMatch;
}

export type HostPromptSource = "sections" | "flattened-tag" | "none";

export interface ExtractedHostPrompt {
	prompt?: string;
	source: HostPromptSource;
}

/**
 * Replay Pi transcript system messages in order and extract only allowlisted
 * host section entries along with how the prompt was discovered.
 *
 * 1. Structured `message.sections` is authoritative when present (string sets,
 *    `null` deletes, matching Pi's `SystemMessage.sections` contract).
 * 2. When another extension returns `{ systemPrompt }` in `before_agent_start`,
 *    Pi's forced-prompt projection flattens all sections into `message.content`
 *    and strips `message.sections`. In that case, extract only exact allowlisted
 *    `<sectionName>...</sectionName>` blocks from `message.content`.
 */
export function extractAllowedSystemPromptDetailed(
	messages: readonly Message[],
	allowedSections: readonly string[] = DEFAULT_ALLOWED_SYSTEM_SECTIONS,
): ExtractedHostPrompt {
	if (allowedSections.length === 0) return { source: "none" };
	const allowSet = new Set(allowedSections);
	const resolved = new Map<string, { value: string; source: Exclude<HostPromptSource, "none"> }>();

	for (const message of messages) {
		if (message.role !== "system") continue;
		const sections = message.sections;
		if (sections && typeof sections === "object") {
			for (const [key, value] of Object.entries(sections)) {
				if (!allowSet.has(key)) continue;
				if (value === null) {
					resolved.delete(key);
				} else if (typeof value === "string") {
					const trimmed = value.trim();
					if (trimmed) {
						resolved.set(key, { value: trimmed, source: "sections" });
					} else {
						resolved.delete(key);
					}
				}
			}
			continue;
		}

		// Fallback for Pi forced-prompt projection where `sections` was flattened into `content`.
		const flatText = systemMessageText(message.content);
		if (!flatText) continue;
		for (const key of allowedSections) {
			const tagged = extractTaggedSectionFromText(flatText, key);
			if (tagged) {
				resolved.set(key, { value: tagged, source: "flattened-tag" });
			}
		}
	}

	const ordered: string[] = [];
	let source: HostPromptSource = "none";
	for (const key of allowedSections) {
		const entry = resolved.get(key);
		if (entry) {
			ordered.push(entry.value);
			source = entry.source === "flattened-tag" && source !== "sections" ? "flattened-tag" : "sections";
		}
	}
	if (ordered.length === 0) return { source: "none" };
	return { prompt: ordered.join("\n\n"), source };
}

export function extractAllowedSystemPrompt(
	messages: readonly Message[],
	allowedSections: readonly string[] = DEFAULT_ALLOWED_SYSTEM_SECTIONS,
): string | undefined {
	return extractAllowedSystemPromptDetailed(messages, allowedSections).prompt;
}

/**
 * Check whether the official `agy acp` `initialize` response explicitly
 * advertises `_meta.antigravity.systemPrompt.append === true`.
 */
export function supportsSystemPromptAppend(initResult: unknown): boolean {
	if (!initResult || typeof initResult !== "object") return false;
	const caps = (initResult as { agentCapabilities?: unknown }).agentCapabilities;
	if (!caps || typeof caps !== "object") return false;
	const meta = (caps as { _meta?: unknown })._meta;
	if (!meta || typeof meta !== "object") return false;
	const agy = (meta as { antigravity?: unknown }).antigravity;
	if (!agy || typeof agy !== "object") return false;
	const sys = (agy as { systemPrompt?: unknown }).systemPrompt;
	if (!sys || typeof sys !== "object") return false;
	return (sys as { append?: unknown }).append === true;
}

/**
 * Build `_meta` for `session/new`. Never pass this on `session/resume` or
 * `session/load`, because `agy` persists the append from `session/new` and
 * stacks duplicate appends sent on reload/resume.
 */
export function buildSessionNewMeta(
	appendPrompt: string | undefined,
	supported: boolean,
): Record<string, unknown> | undefined {
	if (!supported) return undefined;
	const trimmed = appendPrompt?.trim();
	if (!trimmed) return undefined;
	return {
		antigravity: {
			systemPrompt: {
				append: trimmed,
			},
		},
	};
}

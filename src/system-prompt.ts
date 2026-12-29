import type { Message } from "@earendil-works/pi-ai";

/**
 * Allowlist of Pi `system.sections` keys that belong to the surrounding host
 * (for example Paseo's `genui` inline UI reference) rather than Pi's own
 * coding-agent prompt, tool declarations, rules, skills, or workspace context.
 */
export const DEFAULT_ALLOWED_SYSTEM_SECTIONS = ["paseo_system_prompt"] as const;

/**
 * Replay Pi transcript system messages in order and extract only allowlisted
 * section entries. Later string entries replace earlier ones; `null` removes
 * a section, matching Pi's `SystemMessage.sections` contract.
 */
export function extractAllowedSystemPrompt(
	messages: readonly Message[],
	allowedSections: readonly string[] = DEFAULT_ALLOWED_SYSTEM_SECTIONS,
): string | undefined {
	if (allowedSections.length === 0) return undefined;
	const allowSet = new Set(allowedSections);
	const resolved = new Map<string, string>();

	for (const message of messages) {
		if (message.role !== "system") continue;
		const sections = message.sections;
		if (!sections || typeof sections !== "object") continue;
		for (const [key, value] of Object.entries(sections)) {
			if (!allowSet.has(key)) continue;
			if (value === null) {
				resolved.delete(key);
			} else if (typeof value === "string") {
				const trimmed = value.trim();
				if (trimmed) {
					resolved.set(key, trimmed);
				} else {
					resolved.delete(key);
				}
			}
		}
	}

	const ordered: string[] = [];
	for (const key of allowedSections) {
		const value = resolved.get(key);
		if (value) ordered.push(value);
	}
	if (ordered.length === 0) return undefined;
	return ordered.join("\n\n");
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

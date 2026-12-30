import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import {
	buildSessionNewMeta,
	extractAllowedSystemPrompt,
	extractAllowedSystemPromptDetailed,
	supportsSystemPromptAppend,
} from "../src/system-prompt.ts";
import { resolveDesiredEffort } from "../src/effort.ts";

describe("system-prompt allowlist forwarding", () => {
	it("forwards Paseo profile SOUL.md and genui inside sections.paseo_system_prompt while excluding Pi sections", () => {
		const soul = "# SOUL.md - 纯牛马\n\n一步到位把活干干净。";
		const genui = "[paseo-plugin-genui]\nInline UI reference";
		const messages = [
			{
				role: "system",
				content: "ignored",
				sections: {
					preamble: "You are Pi",
					tools: "<tools>bash</tools>",
					rules: "<rules>...</rules>",
					project_context: "<project_context>AGENTS.md</project_context>",
					skills: "<skills>...</skills>",
					paseo_tools: "<paseo_tools>tool_search</paseo_tools>",
					paseo_system_prompt: `${soul}\n\n${genui}`,
				},
			},
		] as unknown as Message[];

		const detailed = extractAllowedSystemPromptDetailed(messages);
		assert.equal(detailed.source, "sections");
		assert.equal(detailed.prompt, `${soul}\n\n${genui}`);
		assert.equal(extractAllowedSystemPrompt(messages), `${soul}\n\n${genui}`);
		assert.ok(!detailed.prompt!.includes("You are Pi"));
		assert.ok(!detailed.prompt!.includes("AGENTS.md"));
		assert.ok(!detailed.prompt!.includes("paseo_tools"));
	});

	it("extracts flattened <paseo_system_prompt> tag when another extension strips sections", () => {
		const messages = [
			{
				role: "system",
				content:
					"You are Pi\n<project_context>ignored</project_context>\n<paseo_system_prompt>\n# SOUL.md - 中介\n\n轻量统筹。\n</paseo_system_prompt>",
			},
		] as unknown as Message[];

		const detailed = extractAllowedSystemPromptDetailed(messages);
		assert.equal(detailed.source, "flattened-tag");
		assert.equal(detailed.prompt, "<paseo_system_prompt>\n# SOUL.md - 中介\n\n轻量统筹。\n</paseo_system_prompt>");
	});

	it("honors null deletion of paseo_system_prompt across transcript system messages", () => {
		const messages = [
			{
				role: "system",
				content: "",
				sections: { paseo_system_prompt: "# SOUL.md - old" },
			},
			{
				role: "system",
				content: "",
				sections: { paseo_system_prompt: null },
			},
		] as unknown as Message[];

		const detailed = extractAllowedSystemPromptDetailed(messages);
		assert.equal(detailed.source, "none");
		assert.equal(detailed.prompt, undefined);
	});

	it("emits _meta.antigravity.systemPrompt.append only when advertised and non-empty", () => {
		const initWithCap = { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } };
		const initWithoutCap = { agentCapabilities: {} };

		assert.equal(supportsSystemPromptAppend(initWithCap), true);
		assert.equal(supportsSystemPromptAppend(initWithoutCap), false);
		assert.equal(buildSessionNewMeta("hello", false), undefined);
		assert.equal(buildSessionNewMeta("   ", true), undefined);
		assert.deepEqual(buildSessionNewMeta("SOUL.md", true), {
			antigravity: { systemPrompt: { append: "SOUL.md" } },
		});
	});
});

describe("resolveDesiredEffort", () => {
	const gemini = {
		id: "gemini-helium",
		reasoning: true,
		thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
	};
	const claude = {
		id: "claude-opus-5-5",
		reasoning: true,
		thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
	};

	it("uses native Antigravity defaults in auto mode when reasoning is unspecified", () => {
		assert.equal(resolveDesiredEffort(gemini, undefined, ["low", "medium", "high", "xhigh"], "auto"), "high");
		assert.equal(resolveDesiredEffort(claude, undefined, ["low", "medium", "high"], "auto"), "medium");
	});

	it("respects explicit reasoning and configured defaultEffort overrides", () => {
		assert.equal(resolveDesiredEffort(gemini, "medium", ["low", "medium", "high", "xhigh"], "auto"), "medium");
		assert.equal(resolveDesiredEffort(gemini, "xhigh", ["low", "medium", "high", "xhigh"], "auto"), "xhigh");
		assert.equal(resolveDesiredEffort(gemini, undefined, ["low", "medium", "high", "xhigh"], "xhigh"), "xhigh");
		assert.equal(resolveDesiredEffort(claude, undefined, ["low", "medium", "high"], "high"), "high");
	});
});

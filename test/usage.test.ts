import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

function isPiCodingAgentPackage(dir: string): boolean {
	try {
		const pkgPath = path.join(dir, "package.json");
		if (!fs.existsSync(pkgPath)) return false;
		const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { name?: string };
		return pkg.name === "@earendil-works/pi-coding-agent";
	} catch {
		return false;
	}
}

function resolvePiCodingAgentRoot(): string {
	const candidates: string[] = [];
	if (process.env.PI_CODING_AGENT_PKG_DIR) {
		candidates.push(process.env.PI_CODING_AGENT_PKG_DIR);
	}
	for (const entry of (process.env.NODE_PATH ?? "").split(path.delimiter)) {
		if (entry) candidates.push(path.join(entry, "@earendil-works", "pi-coding-agent"));
	}
	candidates.push(
		"/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent",
		"/usr/local/lib/node_modules/@earendil-works/pi-coding-agent",
	);

	try {
		const resolved = path.dirname(require.resolve("@earendil-works/pi-coding-agent/package.json"));
		if (isPiCodingAgentPackage(resolved)) return resolved;
	} catch {
		// Fall through to explicit package path candidates.
	}
	for (const candidate of candidates) {
		if (isPiCodingAgentPackage(candidate)) {
			return candidate;
		}
	}
	throw new Error(
		"Could not locate @earendil-works/pi-coding-agent. Set PI_CODING_AGENT_PKG_DIR or NODE_PATH.",
	);
}

const piAgentRoot = resolvePiCodingAgentRoot();
const piAiRoot = path.join(piAgentRoot, "node_modules", "@earendil-works", "pi-ai");

function resolvePackageEntry(pkgRoot: string, subpath: string): string {
	const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8")) as {
		exports?: Record<string, string | { import?: string }>;
	};
	const exportsMap = pkg.exports ?? {};
	const direct = exportsMap[subpath];
	if (direct) {
		const target = typeof direct === "string" ? direct : direct.import;
		if (target) return pathToFileURL(path.join(pkgRoot, target)).href;
	}
	for (const [pattern, value] of Object.entries(exportsMap)) {
		if (!pattern.includes("*")) continue;
		const [prefix, suffix] = pattern.split("*");
		if (prefix !== undefined && suffix !== undefined && subpath.startsWith(prefix) && subpath.endsWith(suffix)) {
			const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
			const target = typeof value === "string" ? value : value.import;
			if (target) {
				return pathToFileURL(path.join(pkgRoot, target.replace("*", matched))).href;
			}
		}
	}
	throw new Error(`Unsupported package subpath ${subpath} in ${pkgRoot}`);
}

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === "@earendil-works/pi-ai") {
			return { url: resolvePackageEntry(piAiRoot, "."), shortCircuit: true };
		}
		if (specifier.startsWith("@earendil-works/pi-ai/")) {
			const sub = `./${specifier.slice("@earendil-works/pi-ai/".length)}`;
			return { url: resolvePackageEntry(piAiRoot, sub), shortCircuit: true };
		}
		if (specifier === "@earendil-works/pi-coding-agent") {
			return { url: resolvePackageEntry(piAgentRoot, "."), shortCircuit: true };
		}
		if (
			context.parentURL &&
			context.parentURL.startsWith(pathToFileURL(repoRoot).href) &&
			(specifier.startsWith("./") || specifier.startsWith("../")) &&
			specifier.endsWith(".js")
		) {
			const parentDir = path.dirname(fileURLToPath(context.parentURL));
			const tsCandidate = path.resolve(parentDir, `${specifier.slice(0, -3)}.ts`);
			if (fs.existsSync(tsCandidate)) {
				return { url: pathToFileURL(tsCandidate).href, shortCircuit: true };
			}
		}
		return nextResolve(specifier, context);
	},
});

const piAi = (await import("@earendil-works/pi-ai")) as typeof import("@earendil-works/pi-ai");
const piAgent = (await import("@earendil-works/pi-coding-agent")) as typeof import("@earendil-works/pi-coding-agent");
const usageTotalsMod = (await import(
	pathToFileURL(path.join(piAgentRoot, "dist", "core", "usage-totals.js")).href
)) as {
	createUsageTotals: () => { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
	addUsageToTotals: (
		totals: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number },
		usage: import("@earendil-works/pi-ai").Usage,
	) => void;
	getUsageCostBreakdown: (
		entries: readonly unknown[],
	) => Array<{ key: string; cost: number; tokens: number }>;
};
const compactionMod = (await import(
	pathToFileURL(path.join(piAgentRoot, "dist", "core", "compaction", "compaction.js")).href
)) as {
	estimateProjectedContextTokens: (
		projection: unknown,
		branchEntries: readonly unknown[],
	) => { tokens: number; usageTokens: number; trailingTokens: number; lastUsageIndex: number | null };
};
const { buildTurnUsage, emptyUsage } = await import("../src/usage.ts");
const { ActiveTurnBridge, MirrorToolRegistry } = await import("../src/tool-bridge.ts");

const { calculateCost, isContextOverflow } = piAi;
const { SessionManager, calculateContextTokens, shouldCompact, DEFAULT_COMPACTION_SETTINGS } = piAgent;
const { createUsageTotals, addUsageToTotals, getUsageCostBreakdown } = usageTotalsMod;
const { estimateProjectedContextTokens } = compactionMod;

type AgyModel = import("@earendil-works/pi-ai").Model<"agy-acp-ui">;
type AssistantMessage = import("@earendil-works/pi-ai").AssistantMessage;
type Usage = import("@earendil-works/pi-ai").Usage;

function makeModel(overrides: Partial<AgyModel> = {}): AgyModel {
	return {
		id: "gemini-4-neon",
		name: "Gemini 4 Neon",
		api: "agy-acp-ui",
		provider: "agy",
		baseUrl: "",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		...overrides,
	};
}

function makeAssistantMessage(
	usage: Usage,
	stopReason: AssistantMessage["stopReason"] = "stop",
	model = makeModel(),
): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage,
		stopReason,
		timestamp: Date.now(),
	};
}

function cacheHitRate(usage: Usage): number {
	const denom = usage.input + usage.cacheRead + usage.cacheWrite;
	return denom > 0 ? usage.cacheRead / denom : 0;
}

describe("buildTurnUsage", () => {
	it("splits real multi-step Turn 2 and Turn 3 traces without false overflow or lost totals", () => {
		const model = makeModel();
		const cases = [
			{
				name: "Turn 2",
				raw: {
					inputTokens: 74_281,
					cachedReadTokens: 2_433_782,
					outputTokens: 16_694,
					thoughtTokens: 8_082,
				},
				latestContextUsed: 166_649,
			},
			{
				name: "Turn 3",
				raw: {
					inputTokens: 164_353,
					cachedReadTokens: 1_361_943,
					outputTokens: 18_781,
					thoughtTokens: 0,
				},
				latestContextUsed: 164_340,
			},
		];

		for (const testCase of cases) {
			const breakdown = buildTurnUsage(model, testCase.raw, testCase.latestContextUsed, {
				splitPolicy: "split",
				stepCount: 18,
			});

			// Before fix, cumulative usage triggers Pi's silent context overflow check.
			assert.equal(isContextOverflow(makeAssistantMessage(breakdown.fullUsage, "stop", model), model.contextWindow), true);

			// After fix, AssistantMessage usage stays bounded to the actual context window occupancy.
			const msg = makeAssistantMessage(breakdown.messageUsage, "stop", model);
			assert.equal(isContextOverflow(msg, model.contextWindow), false, testCase.name);
			assert.equal(calculateContextTokens(msg.usage), testCase.latestContextUsed, testCase.name);
			assert.equal(
				shouldCompact(calculateContextTokens(msg.usage), model.contextWindow, DEFAULT_COMPACTION_SETTINGS),
				false,
				testCase.name,
			);

			// Session totals across messageUsage + extraUsage equal fullUsage exactly.
			assert.ok(breakdown.extraUsage, `${testCase.name} should emit extraUsage`);
			const totals = createUsageTotals();
			addUsageToTotals(totals, breakdown.messageUsage);
			addUsageToTotals(totals, breakdown.extraUsage);

			assert.equal(totals.input, breakdown.fullUsage.input);
			assert.equal(totals.output, breakdown.fullUsage.output);
			assert.equal(totals.cacheRead, breakdown.fullUsage.cacheRead);
			assert.equal(totals.cacheWrite, breakdown.fullUsage.cacheWrite);
			assert.ok(Math.abs(totals.cost - breakdown.fullUsage.cost.total) < 1e-12);

			// Output and thought tokens remain on messageUsage only.
			assert.equal(breakdown.extraUsage.output, 0);
			assert.equal(breakdown.extraUsage.reasoning, undefined);
			assert.equal(breakdown.messageUsage.output, testCase.raw.outputTokens);
			assert.equal(breakdown.thoughtTokens, testCase.raw.thoughtTokens);
			if (testCase.raw.thoughtTokens > 0) {
				assert.equal(breakdown.messageUsage.reasoning, testCase.raw.thoughtTokens);
			}

			// Cache hit ratio is preserved within 0.01%.
			assert.ok(Math.abs(cacheHitRate(breakdown.messageUsage) - cacheHitRate(breakdown.fullUsage)) < 0.0001);

			// fullUsage retains unmodified cumulative totals for Magpie reporting.
			assert.equal(breakdown.fullUsage.input, testCase.raw.inputTokens);
			assert.equal(breakdown.fullUsage.cacheRead, testCase.raw.cachedReadTokens);
			assert.equal(breakdown.fullUsage.output, testCase.raw.outputTokens);
			assert.equal(breakdown.fullUsage.totalTokens, testCase.latestContextUsed);
		}
	});

	it("preserves exact conservation and cache hit ratio when cacheWrite > 0 (Claude model)", () => {
		const model = makeModel({
			id: "claude-opus-5-5",
			name: "Claude Opus 5.5",
			cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
			contextWindow: 1_000_000,
		});
		const raw = {
			inputTokens: 12_345,
			cachedReadTokens: 1_890_123,
			cachedWriteTokens: 210_987,
			outputTokens: 9_432,
			thoughtTokens: 3_210,
		};
		const latestContextUsed = 185_000;

		const breakdown = buildTurnUsage(model, raw, latestContextUsed, { splitPolicy: "split", stepCount: 12 });
		assert.ok(breakdown.extraUsage);
		assert.equal(isContextOverflow(makeAssistantMessage(breakdown.messageUsage, "stop", model), model.contextWindow), false);
		assert.equal(
			breakdown.messageUsage.input + breakdown.messageUsage.cacheRead + breakdown.messageUsage.cacheWrite,
			latestContextUsed,
		);
		assert.equal(breakdown.messageUsage.input + breakdown.extraUsage.input, raw.inputTokens);
		assert.equal(breakdown.messageUsage.cacheRead + breakdown.extraUsage.cacheRead, raw.cachedReadTokens);
		assert.equal(breakdown.messageUsage.cacheWrite + breakdown.extraUsage.cacheWrite, raw.cachedWriteTokens);
		assert.ok(Math.abs(cacheHitRate(breakdown.messageUsage) - cacheHitRate(breakdown.fullUsage)) < 0.0001);

		const totals = createUsageTotals();
		addUsageToTotals(totals, breakdown.messageUsage);
		addUsageToTotals(totals, breakdown.extraUsage);
		assert.equal(totals.input, raw.inputTokens);
		assert.equal(totals.cacheRead, raw.cachedReadTokens);
		assert.equal(totals.cacheWrite, raw.cachedWriteTokens);
		assert.equal(totals.output, raw.outputTokens);
		assert.ok(Math.abs(totals.cost - breakdown.fullUsage.cost.total) < 1e-12);
	});

	it("does not split single-step turns when rawPromptTokens <= latestContextUsed", () => {
		const model = makeModel();
		const raw = {
			inputTokens: 12_000,
			cachedReadTokens: 48_000,
			outputTokens: 800,
			thoughtTokens: 200,
		};
		const breakdown = buildTurnUsage(model, raw, 60_000, { splitPolicy: "split", stepCount: 1 });
		assert.equal(breakdown.extraUsage, undefined);
		assert.notEqual(breakdown.messageUsage, breakdown.fullUsage);
		assert.deepEqual(breakdown.messageUsage, breakdown.fullUsage);
	});

	it("still triggers real context overflow and real threshold compaction", () => {
		const model = makeModel();
		const realOverflow = buildTurnUsage(
			model,
			{ inputTokens: 80_000, cachedReadTokens: 2_200_000, outputTokens: 500 },
			1_060_000,
			{ splitPolicy: "split", stepCount: 3 },
		);
		const overflowMsg = makeAssistantMessage(realOverflow.messageUsage, "stop", model);
		assert.equal(isContextOverflow(overflowMsg, model.contextWindow), true);
		assert.equal(
			shouldCompact(calculateContextTokens(overflowMsg.usage), model.contextWindow, DEFAULT_COMPACTION_SETTINGS),
			true,
		);

		const realCompact = buildTurnUsage(
			model,
			{ inputTokens: 60_000, cachedReadTokens: 1_440_000, outputTokens: 400 },
			1_040_000,
			{ splitPolicy: "split", stepCount: 2 },
		);
		const compactMsg = makeAssistantMessage(realCompact.messageUsage, "stop", model);
		assert.equal(isContextOverflow(compactMsg, model.contextWindow), false);
		assert.equal(
			shouldCompact(calculateContextTokens(compactMsg.usage), model.contextWindow, DEFAULT_COMPACTION_SETTINGS),
			true,
		);
	});

	it("handles length stop with output=0 overflow check accurately", () => {
		const model = makeModel();
		const falseOverflow = buildTurnUsage(
			model,
			{ inputTokens: 74_281, cachedReadTokens: 2_433_782, outputTokens: 0 },
			166_649,
			{ splitPolicy: "split", stepCount: 18 },
		);
		assert.equal(isContextOverflow(makeAssistantMessage(falseOverflow.messageUsage, "length", model), model.contextWindow), false);

		const trueOverflow = buildTurnUsage(
			model,
			{ inputTokens: 40_000, cachedReadTokens: 2_000_000, outputTokens: 0 },
			1_040_000,
			{ splitPolicy: "split", stepCount: 2 },
		);
		assert.equal(isContextOverflow(makeAssistantMessage(trueOverflow.messageUsage, "length", model), model.contextWindow), true);
	});

	it("applies conservative fallback when latestContextUsed is missing", () => {
		const model = makeModel();
		const rawFalse = { inputTokens: 74_281, cachedReadTokens: 2_433_782, outputTokens: 1_000 };

		// Multi-step turn with missing usage_update suppresses false overflow and conserves totals.
		const multiStep = buildTurnUsage(model, rawFalse, undefined, { splitPolicy: "split", stepCount: 18 });
		const expectedAvg = Math.ceil((74_281 + 2_433_782) / 18);
		assert.equal(multiStep.messageUsage.totalTokens, expectedAvg);
		assert.equal(isContextOverflow(makeAssistantMessage(multiStep.messageUsage, "stop", model), model.contextWindow), false);
		assert.ok(multiStep.extraUsage);
		const totals = createUsageTotals();
		addUsageToTotals(totals, multiStep.messageUsage);
		addUsageToTotals(totals, multiStep.extraUsage);
		assert.equal(totals.input, rawFalse.inputTokens);
		assert.equal(totals.cacheRead, rawFalse.cachedReadTokens);
		assert.ok(Math.abs(totals.cost - multiStep.fullUsage.cost.total) < 1e-12);

		// Single-step turn is never capped without usage_update.
		const singleStep = buildTurnUsage(model, rawFalse, undefined, { splitPolicy: "split", stepCount: 1 });
		assert.equal(singleStep.extraUsage, undefined);
		assert.equal(isContextOverflow(makeAssistantMessage(singleStep.messageUsage, "stop", model), model.contextWindow), true);

		// Average step already at or above 99% overflow threshold is never suppressed.
		const avgOverflow = buildTurnUsage(
			model,
			{ inputTokens: 200_000, cachedReadTokens: 2_000_000, outputTokens: 100 },
			undefined,
			{ splitPolicy: "split", stepCount: 2 },
		);
		assert.equal(avgOverflow.extraUsage, undefined);
		assert.equal(isContextOverflow(makeAssistantMessage(avgOverflow.messageUsage, "stop", model), model.contextWindow), true);
	});

	it("respects splitPolicy none and cap-overflow-only", () => {
		const model = makeModel();
		const bigRaw = { inputTokens: 74_281, cachedReadTokens: 2_433_782, outputTokens: 16_694 };
		const smallRaw = { inputTokens: 20_000, cachedReadTokens: 200_000, outputTokens: 500 };

		const noneRes = buildTurnUsage(model, bigRaw, 166_649, { splitPolicy: "none", stepCount: 18 });
		assert.equal(noneRes.extraUsage, undefined);
		assert.deepEqual(noneRes.messageUsage, noneRes.fullUsage);

		const capBig = buildTurnUsage(model, bigRaw, 166_649, { splitPolicy: "cap-overflow-only", stepCount: 18 });
		assert.equal(capBig.extraUsage, undefined);
		assert.equal(isContextOverflow(makeAssistantMessage(capBig.messageUsage, "stop", model), model.contextWindow), false);
		assert.equal(capBig.messageUsage.input + capBig.messageUsage.cacheRead, 166_649);
		assert.equal(capBig.fullUsage.input, bigRaw.inputTokens);

		// Small multi-step turn under overflow threshold stays untouched to avoid dropping totals.
		const capSmall = buildTurnUsage(model, smallRaw, 100_000, { splitPolicy: "cap-overflow-only", stepCount: 3 });
		assert.equal(capSmall.extraUsage, undefined);
		assert.deepEqual(capSmall.messageUsage, capSmall.fullUsage);
	});

	it("avoids jumping to higher cost tier from cumulative prompt size and preserves cost conservation", () => {
		const tieredModel = makeModel({
			id: "tiered-test-model",
			cost: {
				input: 2,
				output: 10,
				cacheRead: 0.2,
				cacheWrite: 2.5,
				tiers: [
					{
						inputTokensAbove: 200_000,
						input: 4,
						output: 20,
						cacheRead: 0.4,
						cacheWrite: 5,
					},
				],
			},
			contextWindow: 1_000_000,
		});
		const raw = {
			inputTokens: 50_000,
			cachedReadTokens: 450_000,
			cachedWriteTokens: 10_000,
			outputTokens: 5_000,
		};
		const latestContextUsed = 120_000;

		// Reference calculation using flat base tier (since single-step context 120k <= 200k).
		const flatBaseModel = {
			...tieredModel,
			cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
		};
		const expectedFull = emptyUsage();
		expectedFull.input = raw.inputTokens;
		expectedFull.cacheRead = raw.cachedReadTokens;
		expectedFull.cacheWrite = raw.cachedWriteTokens;
		expectedFull.output = raw.outputTokens;
		calculateCost(flatBaseModel, expectedFull);

		const breakdown = buildTurnUsage(tieredModel, raw, latestContextUsed, { splitPolicy: "split", stepCount: 5 });
		assert.ok(breakdown.extraUsage);
		assert.ok(Math.abs(breakdown.fullUsage.cost.total - expectedFull.cost.total) < 1e-12);
		assert.ok(Math.abs(breakdown.messageUsage.cost.input + breakdown.extraUsage.cost.input - breakdown.fullUsage.cost.input) < 1e-12);
		assert.ok(Math.abs(breakdown.messageUsage.cost.output + breakdown.extraUsage.cost.output - breakdown.fullUsage.cost.output) < 1e-12);
		assert.ok(
			Math.abs(breakdown.messageUsage.cost.cacheRead + breakdown.extraUsage.cost.cacheRead - breakdown.fullUsage.cost.cacheRead) < 1e-12,
		);
		assert.ok(
			Math.abs(breakdown.messageUsage.cost.cacheWrite + breakdown.extraUsage.cost.cacheWrite - breakdown.fullUsage.cost.cacheWrite) < 1e-12,
		);
		assert.ok(Math.abs(breakdown.messageUsage.cost.total + breakdown.extraUsage.cost.total - breakdown.fullUsage.cost.total) < 1e-12);
	});

	it("sanitizes missing, negative, and NaN usage fields", () => {
		const model = makeModel();
		const missing = buildTurnUsage(model, undefined, 42_000);
		assert.equal(missing.fullUsage.totalTokens, 42_000);
		assert.equal(missing.messageUsage.totalTokens, 42_000);
		assert.equal(missing.extraUsage, undefined);
		assert.equal(missing.thoughtTokens, 0);

		const dirty = buildTurnUsage(
			model,
			{ inputTokens: -10, outputTokens: Number.NaN, cachedReadTokens: 1200.4, thoughtTokens: -5 },
			undefined,
		);
		assert.equal(dirty.fullUsage.input, 0);
		assert.equal(dirty.fullUsage.output, 0);
		assert.equal(dirty.fullUsage.cacheRead, 1200);
		assert.equal(dirty.thoughtTokens, 0);
	});
});

describe("ActiveTurnBridge usage tracking", () => {
	it("increments subturnCount per toolUse flush and stores TurnUsageBreakdown on completePrompt", async () => {
		const model = makeModel();
		const bridge = new ActiveTurnBridge({
			sessionId: "sess-1",
			turnStartMs: Date.now(),
			initialDialogueLength: 1,
			registry: new MirrorToolRegistry(),
			onCancelAgy: () => {},
			batchWindowMs: 0,
		});

		bridge.handleToolUpdate({
			toolCallId: "call-1",
			name: "read_file",
			title: "Read file",
			kind: "read",
			status: "completed",
			rawInput: { Path: "/tmp/a.ts" },
			rawOutput: "hello",
		});

		const first = await bridge.drainSubturn({
			onThinking: () => {},
			onText: () => {},
			onToolBatch: () => {},
		});
		assert.equal(first.kind, "toolUse");
		assert.equal(bridge.subturnCount, 1);

		const breakdown = buildTurnUsage(
			model,
			{ inputTokens: 74_281, cachedReadTokens: 2_433_782, outputTokens: 16_694, thoughtTokens: 8_082 },
			166_649,
			{ splitPolicy: "split", stepCount: 1 + bridge.subturnCount },
		);
		bridge.completePrompt("end_turn", breakdown);

		assert.equal(bridge.finalUsage, breakdown.fullUsage);
		assert.equal(bridge.messageUsage, breakdown.messageUsage);
		assert.equal(bridge.extraUsage, breakdown.extraUsage);
		assert.equal(bridge.reportedThoughtTokens, 8_082);

		const done = await bridge.drainSubturn({
			onThinking: () => {},
			onText: () => {},
			onToolBatch: () => {},
		});
		assert.deepEqual(done, { kind: "done", stopReason: "end_turn" });
		assert.equal(bridge.subturnCount, 1);
	});
});

describe("Pi SessionManager end-to-end integration", () => {
	it("preserves exact session cost/tokens while keeping usage entries out of LLM context and avoiding false overflow", () => {
		const model = makeModel();
		const breakdown = buildTurnUsage(
			model,
			{
				inputTokens: 74_281,
				cachedReadTokens: 2_433_782,
				outputTokens: 16_694,
				thoughtTokens: 8_082,
			},
			166_649,
			{ splitPolicy: "split", stepCount: 18 },
		);
		assert.ok(breakdown.extraUsage);

		const sm = SessionManager.inMemory(repoRoot);
		sm.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Why is thinking hidden?" }],
			timestamp: Date.now(),
		});
		sm.appendUsage(
			"agy_turn_steps",
			model.provider,
			model.id,
			breakdown.extraUsage,
			"Cumulative multi-step agy turn prompt usage",
		);
		const assistantMsg = makeAssistantMessage(breakdown.messageUsage, "stop", model);
		sm.appendMessage(assistantMsg);

		// 1. Usage entry does not leak into LLM context projection.
		const projection = sm.buildSessionProjection();
		assert.equal(projection.messages.length, 2);
		assert.equal(projection.messages[0]?.role, "user");
		assert.equal(projection.messages[1]?.role, "assistant");

		// 2. Context occupancy matches true latestContextUsed and does not trigger overflow/threshold compaction.
		assert.equal(isContextOverflow(assistantMsg, model.contextWindow), false);
		const projectedTokens = estimateProjectedContextTokens(projection, sm.getBranch());
		assert.equal(projectedTokens.tokens, 166_649);
		assert.equal(shouldCompact(projectedTokens.tokens, model.contextWindow, DEFAULT_COMPACTION_SETTINGS), false);

		// 3. Cost breakdown attributes both AssistantMessage + usage entry into one exact model bucket.
		const costBreakdown = getUsageCostBreakdown(sm.getEntries());
		assert.equal(costBreakdown.length, 1);
		assert.equal(costBreakdown[0]?.key, "agy/gemini-4-neon");
		assert.equal(
			costBreakdown[0]?.tokens,
			breakdown.fullUsage.input + breakdown.fullUsage.output + breakdown.fullUsage.cacheRead + breakdown.fullUsage.cacheWrite,
		);
		assert.ok(Math.abs((costBreakdown[0]?.cost ?? 0) - breakdown.fullUsage.cost.total) < 1e-12);
	});
});

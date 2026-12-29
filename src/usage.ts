import { calculateCost, type Model, type Usage } from "@earendil-works/pi-ai";
import { hasNonZeroCost, resolveModelCost } from "./pricing.js";

export type TurnUsageSplitPolicy = "split" | "cap-overflow-only" | "none";

export interface TurnUsageBreakdown {
	fullUsage: Usage;
	messageUsage: Usage;
	extraUsage?: Usage;
	thoughtTokens: number;
}

export interface BuildTurnUsageOptions {
	splitPolicy?: TurnUsageSplitPolicy;
	stepCount?: number;
}

export function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function nonNegativeInt(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
	return Math.round(value);
}

function resolvePricingModel(
	model: Model<"agy-acp-ui">,
	referencePromptTokens: number,
): Model<"agy-acp-ui"> {
	const baseModel = hasNonZeroCost(model.cost) ? model : { ...model, cost: resolveModelCost(model.id) };
	const tiers = baseModel.cost.tiers;
	if (!tiers || tiers.length === 0) return baseModel;

	let rates = baseModel.cost;
	let matchedThreshold = -1;
	for (const tier of tiers) {
		if (referencePromptTokens > tier.inputTokensAbove && tier.inputTokensAbove > matchedThreshold) {
			rates = tier;
			matchedThreshold = tier.inputTokensAbove;
		}
	}

	const flatCost: Model<"agy-acp-ui">["cost"] = {
		input: rates.input,
		output: rates.output,
		cacheRead: rates.cacheRead,
		cacheWrite: rates.cacheWrite,
		...(baseModel.cost.imageOutput !== undefined ? { imageOutput: baseModel.cost.imageOutput } : {}),
	};
	return { ...baseModel, cost: flatCost };
}

function splitPromptComponents(
	input: number,
	cacheRead: number,
	cacheWrite: number,
	targetCap: number,
): [number, number, number] {
	const counts: readonly [number, number, number] = [input, cacheRead, cacheWrite];
	const total = input + cacheRead + cacheWrite;
	if (targetCap <= 0) return [0, 0, 0];
	if (total <= targetCap) return [input, cacheRead, cacheWrite];

	const scale = targetCap / total;
	const floored: [number, number, number] = [0, 0, 0];
	const remainders: Array<{ index: 0 | 1 | 2; frac: number; raw: number }> = [];
	let sum = 0;

	for (const index of [0, 1, 2] as const) {
		const exact = counts[index] * scale;
		const floorVal = Math.min(counts[index], Math.floor(exact));
		floored[index] = floorVal;
		sum += floorVal;
		remainders.push({ index, frac: exact - floorVal, raw: counts[index] });
	}

	let remaining = targetCap - sum;
	remainders.sort((a, b) => {
		if (b.frac !== a.frac) return b.frac - a.frac;
		if (b.raw !== a.raw) return b.raw - a.raw;
		return a.index - b.index;
	});

	for (let i = 0; i < remainders.length && remaining > 0; i++) {
		const idx = remainders[i]!.index;
		if (floored[idx] < counts[idx]) {
			floored[idx] += 1;
			remaining -= 1;
		}
	}

	return floored;
}

/**
 * Split cumulative multi-step `agy acp` turn prompt usage into:
 * - `fullUsage`: unmodified cumulative turn usage (for Magpie accounting)
 * - `messageUsage`: single-step bounded usage attached to Pi's final AssistantMessage
 * - `extraUsage`: excess cumulative prompt usage recorded separately via `pi.appendUsage()`
 *
 * This prevents Pi's `isContextOverflow()` (`input + cacheRead > contextWindow`) from
 * misclassifying cumulative multi-step cache reads as context overflow while preserving
 * exact session token/cost totals and cache hit ratio.
 */
export function buildTurnUsage(
	model: Model<"agy-acp-ui">,
	rawUsage: Record<string, number> | undefined,
	latestContextUsed: number | undefined,
	options?: BuildTurnUsageOptions,
): TurnUsageBreakdown {
	const hasRealContextUsed =
		typeof latestContextUsed === "number" && Number.isFinite(latestContextUsed) && latestContextUsed > 0;
	const realContext = hasRealContextUsed ? Math.round(latestContextUsed) : 0;

	if (!rawUsage) {
		const fullUsage = emptyUsage();
		const messageUsage = emptyUsage();
		if (hasRealContextUsed) {
			fullUsage.totalTokens = realContext;
			messageUsage.totalTokens = realContext;
		}
		return { fullUsage, messageUsage, thoughtTokens: 0 };
	}

	const rawInput = nonNegativeInt(rawUsage.inputTokens);
	const rawOutput = nonNegativeInt(rawUsage.outputTokens);
	const rawCacheRead = nonNegativeInt(rawUsage.cachedReadTokens);
	const rawCacheWrite = nonNegativeInt(rawUsage.cachedWriteTokens);
	const thought = nonNegativeInt(rawUsage.thoughtTokens);
	const rawPromptTokens = rawInput + rawCacheRead + rawCacheWrite;
	const rawOverflowInput = rawInput + rawCacheRead;
	const rawTotal =
		typeof rawUsage.totalTokens === "number" && Number.isFinite(rawUsage.totalTokens) && rawUsage.totalTokens >= 0
			? Math.round(rawUsage.totalTokens)
			: rawPromptTokens + rawOutput;

	const contextWindow =
		typeof model.contextWindow === "number" && Number.isFinite(model.contextWindow) && model.contextWindow > 0
			? model.contextWindow
			: 0;
	const splitPolicy: TurnUsageSplitPolicy = options?.splitPolicy ?? "split";
	const stepCount =
		typeof options?.stepCount === "number" && Number.isFinite(options.stepCount) && options.stepCount >= 1
			? Math.floor(options.stepCount)
			: 1;

	let targetPromptCap: number | undefined;
	let shouldEmitExtra = false;
	let messageTotalTokens = hasRealContextUsed ? realContext : rawTotal;

	if (splitPolicy !== "none" && rawPromptTokens > 0) {
		if (hasRealContextUsed) {
			if (rawPromptTokens > realContext) {
				if (splitPolicy === "split") {
					targetPromptCap = realContext;
					shouldEmitExtra = true;
				} else if (splitPolicy === "cap-overflow-only" && contextWindow > 0) {
					const overflowThreshold = Math.floor(contextWindow * 0.99);
					if (rawOverflowInput >= overflowThreshold && realContext < overflowThreshold) {
						targetPromptCap = realContext;
						shouldEmitExtra = false;
					}
				}
			}
		} else if (stepCount >= 2 && contextWindow > 0) {
			const overflowThreshold = Math.floor(contextWindow * 0.99);
			if (rawOverflowInput >= overflowThreshold) {
				const avgStepPrompt = Math.ceil(rawPromptTokens / stepCount);
				if (avgStepPrompt < overflowThreshold) {
					targetPromptCap = avgStepPrompt;
					messageTotalTokens = avgStepPrompt;
					shouldEmitExtra = splitPolicy === "split";
				}
			}
		}
	}

	const referencePromptTokens = hasRealContextUsed
		? realContext
		: (targetPromptCap ?? rawPromptTokens);
	const pricingModel = resolvePricingModel(model, referencePromptTokens);

	const fullUsage: Usage = {
		input: rawInput,
		output: rawOutput,
		cacheRead: rawCacheRead,
		cacheWrite: rawCacheWrite,
		...(thought > 0 ? { reasoning: thought } : {}),
		totalTokens: hasRealContextUsed ? realContext : rawTotal,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	calculateCost(pricingModel, fullUsage);

	if (targetPromptCap === undefined) {
		const messageUsage: Usage = {
			input: rawInput,
			output: rawOutput,
			cacheRead: rawCacheRead,
			cacheWrite: rawCacheWrite,
			...(thought > 0 ? { reasoning: thought } : {}),
			totalTokens: messageTotalTokens,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		calculateCost(pricingModel, messageUsage);
		return { fullUsage, messageUsage, thoughtTokens: thought };
	}

	const [msgInput, msgCacheRead, msgCacheWrite] = splitPromptComponents(
		rawInput,
		rawCacheRead,
		rawCacheWrite,
		targetPromptCap,
	);
	const extraInput = rawInput - msgInput;
	const extraCacheRead = rawCacheRead - msgCacheRead;
	const extraCacheWrite = rawCacheWrite - msgCacheWrite;
	const extraTotal = extraInput + extraCacheRead + extraCacheWrite;

	const messageUsage: Usage = {
		input: msgInput,
		output: rawOutput,
		cacheRead: msgCacheRead,
		cacheWrite: msgCacheWrite,
		...(thought > 0 ? { reasoning: thought } : {}),
		totalTokens: messageTotalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	calculateCost(pricingModel, messageUsage);

	let extraUsage: Usage | undefined;
	if (shouldEmitExtra && extraTotal > 0) {
		extraUsage = {
			input: extraInput,
			output: 0,
			cacheRead: extraCacheRead,
			cacheWrite: extraCacheWrite,
			totalTokens: extraTotal,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		calculateCost(pricingModel, extraUsage);
	}

	return {
		fullUsage,
		messageUsage,
		...(extraUsage ? { extraUsage } : {}),
		thoughtTokens: thought,
	};
}

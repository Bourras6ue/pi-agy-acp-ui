import type { Model } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";

export type AgyModelCost = Model<"agy-acp-ui">["cost"];

export const ZERO_COST: AgyModelCost = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
};

const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/iu;

/**
 * Explicit model pricing table (USD per 1M tokens, official standard rates
 * effective 2026-12-01, matching local Magpie billing).
 *
 * Takes precedence over `@earendil-works/pi-ai` built-in catalogs because
 * `@earendil-works/pi-ai` 1.7.0 still carries expired 11/30 half-price promo
 * rates for `gemini-4-carbon` and `gemini-4-argon` ($2/$10/$0.1).
 */
export const KNOWN_MODEL_COSTS: Readonly<Record<string, AgyModelCost>> = {
	"gemini-4-neon": { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
	"gemini-4-carbon": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
	"gemini-4-hydrogen": { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
	"gemini-4-argon": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
	"claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
	"claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
	// Orchestrator wrapper models priced at their underlying Gemini 4 tier:
	// - gemini-pro-orchestrator-neon -> Gemini 4 Neon ($3 / $15 / $0.15)
	"gemini-pro-orchestrator-neon": { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
	// - gemini-pro-orchestrator (Orchestrator (Carbon)) -> Gemini 4 Carbon ($4 / $20 / $0.2)
	"gemini-pro-orchestrator": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
	// - gemini-pro-orchestrator-argon -> Gemini 4 Argon ($4 / $20 / $0.2)
	"gemini-pro-orchestrator-argon": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
};

let builtinFallbackCosts: Map<string, AgyModelCost> | undefined;

function normalizeModelId(modelId: string): string {
	return modelId.trim().toLowerCase().replace(EFFORT_SUFFIX_RE, "");
}

function cloneCost(cost: AgyModelCost): AgyModelCost {
	const cloned: AgyModelCost = {
		input: cost.input,
		output: cost.output,
		cacheRead: cost.cacheRead,
		cacheWrite: cost.cacheWrite,
	};
	if (cost.imageOutput !== undefined) {
		cloned.imageOutput = cost.imageOutput;
	}
	if (cost.tiers !== undefined) {
		cloned.tiers = cost.tiers.map((tier) => ({
			input: tier.input,
			output: tier.output,
			cacheRead: tier.cacheRead,
			cacheWrite: tier.cacheWrite,
			inputTokensAbove: tier.inputTokensAbove,
		}));
	}
	return cloned;
}

function hasPositiveRate(rate: number | undefined): boolean {
	return typeof rate === "number" && Number.isFinite(rate) && rate > 0;
}

export function hasNonZeroCost(cost: Partial<AgyModelCost> | null | undefined): boolean {
	if (!cost) return false;
	if (
		hasPositiveRate(cost.input) ||
		hasPositiveRate(cost.output) ||
		hasPositiveRate(cost.cacheRead) ||
		hasPositiveRate(cost.cacheWrite) ||
		hasPositiveRate(cost.imageOutput)
	) {
		return true;
	}
	if (Array.isArray(cost.tiers)) {
		return cost.tiers.some(
			(tier) =>
				Boolean(tier) &&
				(hasPositiveRate(tier.input) ||
					hasPositiveRate(tier.output) ||
					hasPositiveRate(tier.cacheRead) ||
					hasPositiveRate(tier.cacheWrite)),
		);
	}
	return false;
}

export function costsEqual(
	a: Partial<AgyModelCost> | null | undefined,
	b: Partial<AgyModelCost> | null | undefined,
): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	if (
		a.input !== b.input ||
		a.output !== b.output ||
		a.cacheRead !== b.cacheRead ||
		a.cacheWrite !== b.cacheWrite ||
		a.imageOutput !== b.imageOutput
	) {
		return false;
	}
	const tiersA = a.tiers ?? [];
	const tiersB = b.tiers ?? [];
	if (tiersA.length !== tiersB.length) return false;
	for (let i = 0; i < tiersA.length; i++) {
		const ta = tiersA[i];
		const tb = tiersB[i];
		if (!ta || !tb) return false;
		if (
			ta.input !== tb.input ||
			ta.output !== tb.output ||
			ta.cacheRead !== tb.cacheRead ||
			ta.cacheWrite !== tb.cacheWrite ||
			ta.inputTokensAbove !== tb.inputTokensAbove
		) {
			return false;
		}
	}
	return true;
}

function getBuiltinFallbackCosts(): Map<string, AgyModelCost> {
	if (builtinFallbackCosts) return builtinFallbackCosts;
	const map = new Map<string, AgyModelCost>();
	try {
		for (const provider of ["google", "anthropic"] as const) {
			for (const model of getBuiltinModels(provider)) {
				if (!model?.id || !model.cost) continue;
				const key = normalizeModelId(model.id);
				if (!map.has(key) && hasNonZeroCost(model.cost)) {
					map.set(key, cloneCost(model.cost));
				}
			}
		}
	} catch {
		// Best-effort fallback when built-in provider catalogs are unavailable.
	}
	builtinFallbackCosts = map;
	return map;
}

export function resolveModelCost(modelId: string): AgyModelCost {
	const key = normalizeModelId(modelId);
	const known = KNOWN_MODEL_COSTS[key];
	if (known) return cloneCost(known);
	const builtin = getBuiltinFallbackCosts().get(key);
	if (builtin) return cloneCost(builtin);
	return cloneCost(ZERO_COST);
}

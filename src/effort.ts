import type { Model, ThinkingLevel } from "@earendil-works/pi-ai";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type DefaultEffortSetting = "auto" | Effort;

export function isDefaultEffortSetting(value: unknown): value is DefaultEffortSetting {
	return (
		value === "auto" ||
		value === "low" ||
		value === "medium" ||
		value === "high" ||
		value === "xhigh" ||
		value === "max"
	);
}

/**
 * Resolve the target `thought_level` for an `agy acp` model.
 *
 * When `reasoning` is omitted, `"auto"` matches native Antigravity defaults
 * (`high` for Gemini, `medium` for Claude). Note that Paseo's built-in `pi`
 * provider always passes `medium` by default unless a profile or chat selects
 * another level explicitly.
 */
export function resolveDesiredEffort(
	model: Pick<Model<string>, "id" | "reasoning" | "thinkingLevelMap">,
	reasoning: ThinkingLevel | undefined,
	advertisedLevels?: readonly string[],
	defaultEffort: DefaultEffortSetting = "auto",
): string | undefined {
	if (!model.reasoning) return undefined;
	const allowed =
		advertisedLevels && advertisedLevels.length > 0
			? new Set(advertisedLevels)
			: new Set(
					Object.values(model.thinkingLevelMap ?? {}).filter(
						(v): v is string => typeof v === "string" && v.length > 0,
					),
				);
	if (allowed.size === 0) return undefined;

	const fallbackPreference = (): Effort[] => {
		if (defaultEffort === "max") return ["max", "xhigh", "high", "medium", "low"];
		if (defaultEffort === "xhigh") return ["xhigh", "high", "medium", "low"];
		if (defaultEffort === "high") return ["high", "medium", "low"];
		if (defaultEffort === "medium") return ["medium", "high", "low"];
		if (defaultEffort === "low") return ["low", "medium", "high"];
		return model.id.startsWith("claude-")
			? ["medium", "high", "low"]
			: ["high", "medium", "low"];
	};

	const preference: Effort[] =
		reasoning === "minimal" || reasoning === "low"
			? ["low", "medium", "high"]
			: reasoning === "max"
				? ["max", "xhigh", "high", "medium", "low"]
				: reasoning === "xhigh"
					? ["xhigh", "high", "medium", "low"]
					: reasoning === "high"
						? ["high", "medium", "low"]
						: reasoning === "medium"
							? ["medium", "high", "low"]
							: fallbackPreference();

	for (const level of preference) {
		if (allowed.has(level)) return level;
	}
	return [...allowed][0];
}

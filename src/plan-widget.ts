import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const PLAN_WIDGET_KEY = "agy-plan";
const MAX_DISPLAY_STEPS = 20;
const MAX_STEP_TITLE_CHARS = 120;

export type PlanStepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

export interface PlanStep {
	title: string;
	status: PlanStepStatus;
}

function cleanLine(value: string): string {
	const cleaned = value
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "")
		.replace(/\s+/gu, " ")
		.trim();
	if (cleaned.length <= MAX_STEP_TITLE_CHARS) return cleaned;
	return `${cleaned.slice(0, MAX_STEP_TITLE_CHARS - 1)}…`;
}

function normalizeStatus(raw: unknown): PlanStepStatus {
	const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
	if (value === "done" || value === "completed" || value === "complete") return "done";
	if (value === "in_progress" || value === "running" || value === "active") return "in_progress";
	if (value === "skipped" || value === "skip") return "skipped";
	if (value === "failed" || value === "error") return "failed";
	return "pending";
}

export function parseAcpPlanUpdate(update: Record<string, unknown>): PlanStep[] | undefined {
	const entries = Array.isArray(update.entries) ? update.entries : undefined;
	if (!entries) return undefined;
	const steps: PlanStep[] = [];
	for (const entry of entries) {
		if (!entry || typeof entry !== "object") continue;
		const rec = entry as Record<string, unknown>;
		const title = cleanLine(String(rec.content ?? rec.title ?? ""));
		if (!title) continue;
		steps.push({ title, status: normalizeStatus(rec.status) });
	}
	return steps;
}

export function parseUpdateStepsInput(input: unknown): PlanStep[] | undefined {
	if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
	const rawSteps = (input as { steps?: unknown }).steps;
	if (!Array.isArray(rawSteps)) return undefined;
	const steps: PlanStep[] = [];
	for (const entry of rawSteps) {
		if (!entry || typeof entry !== "object") continue;
		const rec = entry as Record<string, unknown>;
		const title = cleanLine(String(rec.title ?? rec.content ?? ""));
		if (!title) continue;
		steps.push({ title, status: normalizeStatus(rec.status) });
	}
	return steps;
}

function statusMarker(status: PlanStepStatus): string {
	switch (status) {
		case "done":
			return "[x]";
		case "in_progress":
			return "[>]";
		case "skipped":
			return "[-]";
		case "failed":
			return "[!]";
		case "pending":
		default:
			return "[ ]";
	}
}

/**
 * Format plan steps as plain string lines so `ctx.ui.setWidget` renders
 * identically in Pi's terminal TUI and Paseo's RPC mode (which accepts only string[]).
 */
export function formatPlanWidgetLines(steps: readonly PlanStep[]): string[] {
	if (steps.length === 0) return [];
	const finished = steps.filter((s) => s.status === "done" || s.status === "skipped").length;
	const failed = steps.filter((s) => s.status === "failed").length;
	const header =
		failed > 0
			? `Antigravity Plan (${finished}/${steps.length}, ${failed} failed)`
			: `Antigravity Plan (${finished}/${steps.length})`;

	const lines: string[] = [header];
	const visible = steps.slice(0, MAX_DISPLAY_STEPS);
	for (const step of visible) {
		const suffix =
			step.status === "skipped" || step.status === "failed" ? ` (${step.status})` : "";
		lines.push(`${statusMarker(step.status)} ${step.title}${suffix}`);
	}
	if (steps.length > MAX_DISPLAY_STEPS) {
		lines.push(`... (+${steps.length - MAX_DISPLAY_STEPS} more steps)`);
	}
	return lines;
}

export class PlanWidgetController {
	private lastRenderedKey = "";
	private visible = false;

	updateFromPlan(update: Record<string, unknown>, ctx: ExtensionContext | undefined): void {
		const steps = parseAcpPlanUpdate(update);
		if (!steps) return;
		this.applySteps(steps, ctx);
	}

	updateFromToolCall(
		status: string | undefined,
		input: unknown,
		ctx: ExtensionContext | undefined,
	): void {
		if (status === "failed") return;
		const steps = parseUpdateStepsInput(input);
		if (!steps) return;
		this.applySteps(steps, ctx);
	}

	applySteps(steps: readonly PlanStep[], ctx: ExtensionContext | undefined): void {
		if (!ctx?.hasUI) return;
		if (steps.length === 0) {
			this.clear(ctx);
			return;
		}
		const lines = formatPlanWidgetLines(steps);
		const key = lines.join("\n");
		if (key === this.lastRenderedKey && this.visible) return;
		this.lastRenderedKey = key;
		this.visible = true;
		ctx.ui.setWidget(PLAN_WIDGET_KEY, lines);
	}

	clear(ctx: ExtensionContext | undefined): void {
		if (!this.visible && !this.lastRenderedKey) return;
		this.lastRenderedKey = "";
		this.visible = false;
		if (ctx?.hasUI) {
			ctx.ui.setWidget(PLAN_WIDGET_KEY, undefined);
		}
	}
}

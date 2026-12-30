# Changelog

## [Unreleased]

### Added
- **Loopback Paseo host-tool MCP bridge (`src/paseo-mcp-bridge.ts`, `/agy paseo-mcp`)**: Exposes Pi's `paseo`-namespaced orchestration tools (`create_agent`, `list_profiles`, `create_workspace`, etc.) to `agy acp` via an ephemeral-token loopback HTTP MCP server (`tool_search` / `tool_call` meta-tools) executing through Pi's official `ExtensionToolContext.executeTool()` attached during `agy_tool` calls (default `on`, requires `native` tool activity).
- **Configurable default effort (`src/effort.ts`, `/agy default-effort`)**: Aligns unspecified calls in `auto` mode with native `antigravity` defaults (`high` for Gemini, `medium` for Claude), with explicit documentation for Paseo's hardcoded `medium` default on the `pi` provider.
- **Host prompt forwarding diagnostics (`src/system-prompt.ts`)**: Added `extractAllowedSystemPromptDetailed()` and live forwarding diagnostics in `/agy status` and `/agy system-prompt status`, confirming Paseo profile `systemPrompt` (`SOUL.md`) + plugins inside `sections.paseo_system_prompt` are preserved on `session/new`.
- Unit tests in `test/system-prompt.test.ts` and `test/paseo-mcp-bridge.test.ts`.

### Fixed
- Prevented ACP `MCP Tool tool_search` calls whose `rawInput` contains `query` from being misclassified as `agy_search` (`src/tool-bridge.ts`).

## [0.4.0] - 2026-12-29

### Added
- **Native Pi tool cards & pure thinking separation (`native` default mode)**:
  - Separated `agent_thought_chunk` into pure Pi thinking blocks, keeping tool calls and plans out of thinking text (`src/tool-bridge.ts`, `src/mirror-tools.ts`).
  - Bridged in-flight `agy acp` tool calls across Pi `toolUse` sub-turns with a 50ms parallel batch window, streaming `onUpdate` progress, command exit codes, and line-numbered diffs, while keeping token usage, cost, and Magpie telemetry recorded once on the final sub-turn.
  - Wrapped Pi built-in `read`, `edit`, `write`, and `bash` tools (passing non-`agy` calls straight through to Pi's local built-ins) alongside `agy_search` and `agy_tool` (active only while using `agy/*` in `native` mode), aligning with Paseo's native tool detail types and restoring folded reasoning in `better-paseo` standard view.
  - Kept `/agy tool-activity [native|compact|full|off]` so users can switch back to legacy thinking-block output at any time.
- **Dedicated Plan / step progress widget (`src/plan-widget.ts`)**:
  - Rendered ACP `plan` and `update_steps` updates via `ctx.ui.setWidget("agy-plan", string[])` for full terminal TUI and Paseo RPC compatibility, with automatic cleanup on turn end, error, cancel, or model switch.
- **Allowlisted host `systemPrompt.append` forwarding (`src/system-prompt.ts`)**:
  - Forwarded only the allowlisted `paseo_system_prompt` section (excluding all Pi system prompt sections and `paseo_tools`) via official `_meta.antigravity.systemPrompt.append` on `session/new` when advertised by `initialize`, never duplicating on `session/resume` or `session/load`.
  - Added flattened-content tag fallback so `paseo_system_prompt` still extracts cleanly when another extension returns `{ systemPrompt }` from `before_agent_start`.
  - Added `/agy system-prompt [status|on|off]` toggle (default `on`); `mcpServers` remains `[]`.
- **Structured `elicitation/create` form UI**:
  - Upgraded `handleElicitation` to parse `requestedSchema.properties` and present `oneOf`/`enum` single-select lists via `ctx.ui.select()` (including `<field>_other` custom input), `boolean` via `ctx.ui.confirm()`, multi-select `array` lists, and typed `string`/`number` inputs keyed to exact schema property names.

### Fixed
- **False context-overflow auto-compaction on multi-step tool turns (`src/usage.ts`, `test/usage.test.ts`)**: Split cumulative multi-step `agy` prompt usage into single-step `AssistantMessage.usage` (bounded by real `usage_update.used` context occupancy, with multi-step average fallback) plus a separate `pi.appendUsage({ kind: "agy_turn_steps", ... })` entry, preventing Pi's `isContextOverflow()` from misclassifying cumulative cache reads as context overflow while conserving exact session token/cost totals, cache hit rate, tiered pricing, and full unsplit Magpie telemetry.
- Prioritized explicit `nativeName` classification before `rawInput` and broad ACP `kind`, preventing `call_mcp_tool` (`kind: "execute"`) from mapping to `bash` and `write_file` (`kind: "edit"`) from mapping to `edit`.
- Suppressed empty `{}` `rawOutput` serialization, duplicate bash exit-code prefixes, oversized multiline titles, mid-flight `mirrorName` drift, and relayed `<uuid>:<callId>` subagent calls.
- Committed synced session state and detached active turn handles before ending streams, guarded subsequent prompts behind `lastCleanupPromise`, synchronized `before_agent_start` `selectedTools`, and flagged silent `agy` executor errors (`⚠ agent executor error: ...`) as turn failures.

## [0.3.2] - 2026-12-04

### Fixed
- Added explicit standard USD / 1M token pricing (`src/pricing.ts`) for all `agy/*` ACP models (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-4-argon`, `claude-opus-5-5`, `claude-sonnet-5-5`, and the three `gemini-pro-orchestrator*` models), with lazy fallback lookup against `@earendil-works/pi-ai` built-in Google/Anthropic catalogs for future dynamic models.
- Populated `usage.cost` after each turn via `calculateCost(model, usage)` from `@earendil-works/pi-ai` (falling back to `resolveModelCost(model.id)` when an older zero-cost model snapshot is passed), fixing `$0.00` display in Pi session logs and Orca usage panels while preserving `usage.totalTokens` context tracking.
- Automatically migrated persisted zero-cost `agy` entries in `~/.pi/agent/models-store.json` during offline `refreshModels` restoration without requiring manual `/agy refresh`.

## [0.3.1] - 2026-12-03

### Added
- Added standalone Antigravity App & CLI global hook (`hooks/magpie-usage-hook.mjs` + `.cmd`) for `PostInvocation` / `Stop` to report direct Antigravity App and standalone `agy` CLI usage to local Magpie under unified `provider: "antigravity"` (omitting `session` so Magpie automatically deduplicates against Antigravity local session files).
- Marked `pi-agy-acp-ui` child `agy` processes with `PI_AGY_ACP_UI_MANAGED=1` in `src/child-env.ts` so Pi-managed ACP turns are never double-reported by the global hook.

### Changed
- Increased warm `agy acp` session idle eviction timeout from 10 minutes to 30 minutes (`DEFAULT_IDLE_EVICT_MS`).

## [0.3.0] - 2026-12-03

### Added
- Non-proxy local Magpie usage reporting (`POST http://127.0.0.1:3425/v1/magpie/usage/requests`), enabled by default and silently skipped when Magpie is not running.
- Reports only post-turn accounting metadata (`t`, `agent`, `provider`, `model`, `req`, `served`, token counts, `reasoning`, `effort`, `ms`, `ttft_ms`, `first_text_ms`, `status`, `rid`, `session`, and sanitized `err` on failures) — zero prompts, replies, tool payloads, or credentials ever pass through Magpie.
- Aligns start timestamp (`t`) + duration (`ms`) and Pi `session` ID with Magpie's session ledger matcher to prevent double-counting with Pi local session reading.
- Added `/agy magpie [status|on|off|url <baseUrl|reset>]` command with Tab completions, plus `AGY_MAGPIE_USAGE`, `AGY_MAGPIE_USAGE_URL`, and `AGY_MAGPIE_API_KEY` environment overrides.

## [0.2.1] - 2026-12-03

### Added
- Added `yolo` approval mode (auto-approve all edits, commands, and tools via official `agy acp --dangerously-skip-permissions` plus client-side permission auto-approval fallback) and set `yolo` as the default mode.
- Seamless `agy acp` process restart with `session/resume` when toggling between `yolo` and interactive modes (`accept-edits`, `default`, `plan`) mid-session.

## [0.2.0] - 2026-12-03

### Added
- Current Antigravity account display in `/agy status` (email, auth method, and plan tier).
- Live account & quota commands via unmodified official `agy` CLI:
  - `/agy account` (aliases: `whoami`, `me`)
  - `/agy usage` (alias: `quota`) with progress bars, exact remaining percentage, relative countdown, and local reset time
  - `/agy credits` for remaining G1 AI credits
- Tab argument completions (`getArgumentCompletions`) for `/agy` subcommands and options, plus interactive picker for `/agy tool-activity`.

## [0.1.0] - 2026-12-03

### Added
- Initial release of `pi-agy-acp-ui` as a standalone Pi package.
- Zero-dependency ACP v1 JSON-RPC 2.0 client wrapping the unmodified official `agy acp` binary.
- Exposes all Antigravity CLI models (`claude-opus-5-5`, `claude-sonnet-5-5`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, and `gemini-pro-orchestrator*`) under the `agy` provider.
- Supports native Antigravity tool execution, interactive permission prompts, multi-turn warm process reuse, cross-restart `session/resume`, and `/agy` commands (`status`, `mode`, `tool-activity`, `refresh`).

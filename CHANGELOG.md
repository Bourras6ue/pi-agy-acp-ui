# Changelog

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

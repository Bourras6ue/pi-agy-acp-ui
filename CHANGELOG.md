# Changelog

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

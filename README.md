# pi-agy-acp-ui

Compliant third-party ACP UI provider package for [Pi](https://pi.dev) that wraps the unmodified official Google Antigravity CLI (`agy acp`).

## Features

- **Full Antigravity CLI model catalog under `/model` (`agy/*`)**:
  - Dynamically discovered from local `agy acp` (including `agy/gemini-helium`, `agy/gemini-4-neon`, `agy/gemini-4-carbon`, `agy/gemini-4-hydrogen`, `agy/claude-opus-5-5`, `agy/claude-sonnet-5-5`, and `agy/gemini-pro-orchestrator*` models with per-model reasoning levels).
- **Pure thinking separation & native Pi tool cards (default `native` mode)**:
  - Thinking blocks receive only `agent_thought_chunk`, keeping tool execution logs and plans out of reasoning text.
  - Bridges in-flight `agy acp` tool calls across Pi `toolUse` sub-turns with a 50ms parallel batch window, live progress updates, command exit codes, and unified file diffs.
  - Wraps Pi's built-in `read`, `edit`, `write`, and `bash` tools (passing all non-`agy` calls straight through to Pi's local built-in implementations) alongside `agy_search` and `agy_tool` (active only while using `agy/*` in `native` mode), so both terminal Pi and Paseo (`better-paseo` standard view) render native tool cards and folded reasoning.
  - Renders ACP `plan` and `update_steps` progress in a dedicated RPC-compatible `agy-plan` widget (`ctx.ui.setWidget`), automatically cleared on turn end, error, abort, or provider switch.
  - Keeps `/agy tool-activity [native|compact|full|off]` for one-command fallback to legacy text-in-thinking display.
- **Compliant ACP UI wrapper, allowlisted host prompt forwarding & loopback Paseo tool bridge**:
  - Runs the unmodified local official `agy` binary (`agy acp`) and preserves Antigravity's native agent loop, tools, and auth without token extraction, binary patching, prompt cloaking, or Pi system-prompt/built-in tool forwarding.
  - Forwards only the allowlisted `paseo_system_prompt` host section (which Paseo fills with `agentProfiles[].systemPrompt` plus plugins such as `genui`) via official `_meta.antigravity.systemPrompt.append` on `session/new` when advertised by `initialize` (never duplicated on `session/resume` or `session/load`, and resilient when another extension flattens `sections` via `forceSystemPrompt`). Toggleable via `/agy system-prompt [status|on|off]`.
  - When running inside Paseo with `native` tool activity, exposes Pi's `paseo`-namespaced host orchestration tools (`create_agent`, `list_profiles`, `create_workspace`, etc.) to `agy acp` via a loopback-only, ephemeral-token HTTP MCP server (`tool_search` + `tool_call` meta-tools) executing strictly through Pi's official `ExtensionToolContext.executeTool()` — zero temp-file or credential scraping. Toggleable via `/agy paseo-mcp [status|on|off]`.
  - Bridges `session/request_permission` and structured `elicitation/create` forms (single-select `oneOf`/`enum` + custom `_other`, `boolean`, multi-select `array`, and text/number fields) directly to Pi's interactive UI.
- **Session continuity & hygiene**:
  - Keeps warm `agy acp` sessions in memory (up to 4, 30-minute idle eviction) and persists Pi-to-ACP session bindings across multi-subturn tool runs for cross-restart `session/resume`.
  - Automatically cleans up ephemeral sessions when Pi runs with `--no-session`.
- **Non-proxy Magpie usage reporting (optional, default on)**:
  - After each `agy` prompt finishes, asynchronously posts accounting metadata once (model, effort, token counts, `ttft_ms`, `first_text_ms`, duration, status, idempotent `rid`) to local Magpie `POST http://127.0.0.1:3425/v1/magpie/usage/requests` so direct ACP calls appear in Magpie's Usage / Requests view without proxying any traffic.
  - Silently skipped if Magpie is not running; configurable via `/agy magpie [on|off|status|url]` or `AGY_MAGPIE_USAGE` / `AGY_MAGPIE_USAGE_URL` / `AGY_MAGPIE_API_KEY`.

## Project Layout

```text
pi-agy-acp-ui/
├── package.json          # Pi package manifest ("pi.extensions": ["./extensions/index.ts"])
├── extensions/
│   └── index.ts          # Extension entry point
├── hooks/
│   ├── magpie-usage-hook.mjs  # Optional global Antigravity App / CLI PostInvocation & Stop hook
│   └── magpie-usage-hook.cmd  # Windows wrapper for ~/.gemini/config/hooks.json
├── src/
│   ├── index.ts          # ACP client, provider registration, session lifecycle, /agy commands
│   ├── tool-bridge.ts    # ACP tool snapshot merging, classification, parallel batch queue & waiters
│   ├── mirror-tools.ts   # Wrapped built-in read/edit/write/bash + agy_search/agy_tool & activation
│   ├── plan-widget.ts    # ACP plan & update_steps -> RPC-compatible agy-plan string widget
│   ├── system-prompt.ts  # Allowlisted paseo_system_prompt extraction & session/new append check
│   ├── usage.ts          # Multi-step turn usage splitting (prevents false context overflow)
│   ├── pricing.ts        # Standard USD/1M token pricing & built-in catalog fallback
│   ├── account-usage.ts  # Compliant official `agy` CLI account & quota queries and formatting
│   ├── child-env.ts      # Child-process env filtering & duplicate-hook guard
│   └── magpie-usage.ts   # Non-proxy post-turn accounting reporter for local Magpie
├── tsconfig.json
├── CHANGELOG.md
├── LICENSE
└── README.md
```

Runtime state (`config.json`, `sessions.json`, `account-tiers.json`, `utility-cwd`) is kept separately under `~/.pi/agent/agy-acp-ui/`.

## Installation

Install directly from GitHub:

```bash
pi install git:github.com/Bourras6ue/pi-agy-acp-ui
```

Or install from a local clone:

```bash
pi install ./pi-agy-acp-ui
```

Ensure `"agy/**"` is listed in `enabledModels` inside `~/.pi/agent/settings.json`.

## Slash Commands

- `/agy` or `/agy status` — Show current account, binary path, approval mode, tool activity mode, host prompt forwarding status, warm bindings, and models.
- `/agy account` (aliases: `/agy whoami`, `/agy me`) — Live-query the currently signed-in Antigravity CLI account (email, auth method, tier, and quick quota summary).
- `/agy usage` (alias: `/agy quota`) — Live-query account & model quota usage via unmodified `agy usage --json` (5h & weekly limits, progress bars, countdown, and local reset time).
- `/agy credits` — Live-query remaining G1 AI credits via unmodified `agy -p /credits`.
- `/agy mode [yolo|accept-edits|default|plan]` — Set Antigravity ACP approval mode (opens selector when omitted; default: `yolo`, auto-approving all edits, commands, and tools).
- `/agy default-effort [auto|low|medium|high|xhigh|max]` — Set fallback reasoning effort when unspecified (`auto` uses `high` for Gemini and `medium` for Claude, matching native `antigravity`).
- `/agy tool-activity [native|compact|full|off]` — Switch between native Pi tool cards & plan widget (`native`, default) or legacy thinking-block display (`compact` / `full` / `off`).
- `/agy system-prompt [status|on|off]` — Toggle allowlisted `paseo_system_prompt` forwarding on `session/new` (default: `on`) and inspect last session's forwarding status.
- `/agy paseo-mcp [status|on|off]` — Toggle the loopback MCP bridge exposing Pi's `paseo`-namespaced host orchestration tools to `agy acp` (default: `on`, requires `/agy tool-activity native`).
- `/agy magpie [status|on|off|url <baseUrl|reset>]` — Inspect or configure non-proxy local Magpie usage reporting (default: `on`, `http://127.0.0.1:3425`).
- `/agy refresh` — Refresh the model list from local `agy acp`.

## Migrating from Paseo `antigravity` / `better-paseo-antigravity`

- **Profile `systemPrompt` (`SOUL.md`)**: Paseo merges `agentProfiles[].systemPrompt` and plugin instructions into `sections.paseo_system_prompt`, which `pi-agy-acp-ui` forwards on `session/new`.
- **Default thinking level**: Paseo's built-in `pi` provider hardcodes `medium` when no `thinkingOptionId` is selected, overriding provider defaults. Always set `thinkingOptionId` explicitly in `agentProfiles` (or per chat); `/agy default-effort` applies when `reasoning` is omitted in standalone/unspecified calls.
- **Approval mode**: Paseo's `pi` provider exposes only `default`; ACP approval mode is managed via `/agy mode [yolo|accept-edits|default|plan]` (default `yolo`).
- **Plugin-only features**: `pi-agy-acp-ui` does not replicate `better-paseo-antigravity`'s Swarm board / local activity monitor or native wire steer. Live account and quota reporting is available via `/agy account`, `/agy usage`, and `/agy credits`.

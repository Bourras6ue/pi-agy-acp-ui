# pi-agy-acp-ui

Compliant third-party ACP UI provider package for [Pi](https://pi.dev) that wraps the unmodified official Google Antigravity CLI (`agy acp`).

## Features

- **Full Antigravity CLI model catalog under `/model` (`agy/*`)**:
  - `agy/claude-opus-5-5` (`low` / `medium` / `high`)
  - `agy/claude-sonnet-5-5` (`low` / `medium` / `high`)
  - `agy/gemini-4-neon` (`low` / `medium` / `high` / `xhigh`)
  - `agy/gemini-4-carbon` (`low` / `medium` / `high`)
  - `agy/gemini-4-hydrogen` (`low` / `medium` / `high` / `xhigh`)
  - `agy/gemini-pro-orchestrator` / `gemini-pro-orchestrator-argon` / `gemini-pro-orchestrator-neon`
- **Pure ACP UI wrapper**:
  - Runs the unmodified local official `agy` binary (`agy acp`).
  - Preserves Antigravity's native agent loop, tools, and auth without token extraction, binary patching, prompt cloaking, or external MCP tool hijacking.
  - Bridges `session/request_permission` and `elicitation/create` directly to Pi's interactive UI.
- **Session continuity & hygiene**:
  - Keeps warm `agy acp` sessions in memory (up to 4, 30-minute idle eviction) and persists Pi-to-ACP session bindings for cross-restart `session/resume`.
  - Automatically cleans up ephemeral sessions when Pi runs with `--no-session`.

- **Non-proxy Magpie usage reporting (optional, default on)**:
  - After each turn finishes, asynchronously posts accounting metadata only (model, effort, token counts, `ttft_ms`, `first_text_ms`, duration, status, idempotent `rid`) to local Magpie `POST http://127.0.0.1:3425/v1/magpie/usage/requests` so direct ACP calls appear in Magpie's Usage / Requests view without proxying any traffic.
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

- `/agy` or `/agy status` — Show current account, binary path, approval mode, tool activity mode, warm bindings, and models.
- `/agy account` (aliases: `/agy whoami`, `/agy me`) — Live-query the currently signed-in Antigravity CLI account (email, auth method, tier, and quick quota summary).
- `/agy usage` (alias: `/agy quota`) — Live-query account & model quota usage via unmodified `agy usage --json` (5h & weekly limits, progress bars, countdown, and local reset time).
- `/agy credits` — Live-query remaining G1 AI credits via unmodified `agy -p /credits`.
- `/agy mode [yolo|accept-edits|default|plan]` — Set Antigravity ACP approval mode (opens selector when omitted; default: `yolo`, auto-approving all edits, commands, and tools).
- `/agy tool-activity [compact|full|off]` — Control tool call activity verbosity in thinking blocks (opens selector when omitted).
- `/agy magpie [status|on|off|url <baseUrl|reset>]` — Inspect or configure non-proxy local Magpie usage reporting (default: `on`, `http://127.0.0.1:3425`).
- `/agy refresh` — Refresh the model list from local `agy acp`.

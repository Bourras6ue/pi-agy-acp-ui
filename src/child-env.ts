const STRIPPED_ORCA_HOOK_VARS = new Set([
	"ORCA_AGENT_HOOK_ENDPOINT",
	"ORCA_AGENT_HOOK_PORT",
	"ORCA_AGENT_HOOK_TOKEN",
	"ORCA_AGENT_HOOK_NODE",
	"ORCA_AGENT_HOOK_ENV",
	"ORCA_AGENT_HOOK_VERSION",
	"ORCA_AGENT_LAUNCH_TOKEN",
]);

/**
 * Build the environment for spawned `agy` child processes.
 *
 * Strips Orca's per-pane status-hook callback variables so the child `agy`
 * process does not emit duplicate `/hook/antigravity` status events alongside
 * Pi's own `orca-agent-status` extension. Orca CLI and orchestration variables
 * (`ORCA_CLI_COMMAND`, `ORCA_TERMINAL_HANDLE`, `ORCA_ENVIRONMENT`, etc.) are
 * preserved so commands run inside `agy` can still call `orca orchestration`.
 */
export function buildAgyChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (value === undefined) continue;
		if (STRIPPED_ORCA_HOOK_VARS.has(key.toUpperCase())) continue;
		out[key] = value;
	}
	// Tell the optional global Antigravity Magpie usage hook that `pi-agy-acp-ui`
	// already owns reporting for this child process, preventing double-reporting.
	out.PI_AGY_ACP_UI_MANAGED = "1";
	return out;
}

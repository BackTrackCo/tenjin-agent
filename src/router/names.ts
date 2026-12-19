/**
 * THE NAMES THE HARNESS KNOWS THE ROUTER BY, spelled once. `install` registers
 * the Claude Code plugin {@link PLUGIN_NAME}, whose MCP server is
 * {@link MCP_SERVER_NAME}, and Claude Code names a plugin's tools
 * `mcp__plugin_<plugin>_<server>__<tool>`. The plugin's hooks, the server's own
 * name and every hint line the hooks inject read these, so a rename moves them
 * together.
 *
 * A module of its own because the hooks need the tool name and must not load
 * `install` to get it: their chunk graph is the product's floor.
 */
export const PLUGIN_NAME = 'eververb';
export const MCP_SERVER_NAME = 'router';
/** The marketplace `install` adds from the package, so the plugin id is `eververb@eververb-cli`. */
export const MARKETPLACE_NAME = 'eververb-cli';
export const PLUGIN_ID = `${PLUGIN_NAME}@${MARKETPLACE_NAME}`;
/** The id Claude Code gives the same plugin loaded from a skills-directory folder. */
export const SKILLS_DIR_PLUGIN_ID = `${PLUGIN_NAME}@skills-dir`;
/** How a plugin's `hooks.json` and `claude mcp` name the plugin's own server. */
export const PLUGIN_SERVER = `plugin:${PLUGIN_NAME}:${MCP_SERVER_NAME}`;
export const TOOL_PREFIX = `mcp__plugin_${PLUGIN_NAME}_${MCP_SERVER_NAME}`;
export const REQUEST_TOOL = `${TOOL_PREFIX}__request`;
export const SUBAGENT_TOOL = `${TOOL_PREFIX}__subagent`;
/** The tool the plugin's hook legs call, which its own deny hook keeps from the model. */
export const PLUGIN_HOOK_TOOL = `${TOOL_PREFIX}__hook`;

/**
 * EVERY EVERVERB MCP TOOL, as Claude Code names the plugin's server's tools. A DeepSeek
 * worker's model is offered none of them, so a worker starts no DeepSeek worker and pays
 * for nothing outside its job. An `eververb mcp` that starts inside a worker also has none
 * of them but `hook`, whatever name it is registered under (`buildRouterMcpServer`).
 */
export const CLAUDE_EVERVERB_TOOLS: readonly string[] = [
  'subagent',
  'subagent_activity',
  'request',
  'approve',
  'hook',
].map((tool) => `${TOOL_PREFIX}__${tool}`);

/**
 * Is this process one Claude Code launched from the plugin? Claude Code sets
 * `CLAUDE_PLUGIN_ROOT` for a plugin's MCP server and its command hooks
 * (checked on 2.1.296), and not for a server registered in `~/.claude.json`.
 */
export function launchedByPlugin(env: NodeJS.ProcessEnv = process.env): boolean {
  const root = env.CLAUDE_PLUGIN_ROOT;
  return typeof root === 'string' && root.length > 0;
}

/** The agent hosts the router serves, as the CLI names them to the server. */
export const HARNESSES = ['claude', 'codex'] as const;
export type Harness = (typeof HARNESSES)[number];

/**
 * Codex names an MCP tool `mcp__<server>__<tool>`, and its plugin's server is
 * {@link MCP_SERVER_NAME}, so the grant key and the tool name move together.
 */
export const CODEX_REQUEST_TOOL = `mcp__${MCP_SERVER_NAME}__request`;
/** The tool the Codex plugin's routing legs call, which its own deny hook keeps from the model. */
export const CODEX_HOOK_TOOL = `mcp__${MCP_SERVER_NAME}__hook`;

/**
 * The request tool's name as the host exposes it, so an offer line never names
 * a tool the model does not have: the plugin's tool in Claude Code, and the
 * Codex plugin's tool in Codex.
 */
export function requestToolName(host: Harness = 'claude'): string {
  return host === 'codex' ? CODEX_REQUEST_TOOL : REQUEST_TOOL;
}

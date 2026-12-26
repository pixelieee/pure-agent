// @pure-agent/mcp: an MCP client. McpHub connects to servers (stdio, streamable HTTP) and serves their tools to
// agents as deferred tools (AgentOptions.deferred), so a large tool set stays out of every request.
export { checkServer, MAX_TOOL_NAME, type McpScope, type McpServerConfig, mcpToolName, SERVER_KEYS, serverHash, toolPrefix } from "./config.js";
export type { McpState } from "./connection.js";
export { serverEnv } from "./env.js";
export { McpHub, type McpHubOptions, type McpServerStatus, type McpTool, type McpToolAnnotations } from "./hub.js";
export { type CallResult, cutAt, INLINE_CHARS, MAX_IMAGES, toOutput } from "./result.js";

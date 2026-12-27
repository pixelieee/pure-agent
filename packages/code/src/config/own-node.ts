// The switch with which an app made with Electron runs pure on the Node inside it. It is meant for pure alone: another
// Electron program that inherits it, such as one started by a command, a hook or an MCP server, would come up as plain Node.
const SWITCH = "ELECTRON_RUN_AS_NODE";

/** Take the switch out of `env`; returns what pure has to give to a copy of itself that it starts (empty without one). */
export function takeNodeSwitch(env: Record<string, string | undefined>): Record<string, string> {
  const value = env[SWITCH];
  delete env[SWITCH];
  return value === undefined ? {} : { [SWITCH]: value };
}

// The MCP servers that could not be connected when pure started, said once each, so that a missing tool has a reason. (Over
// --rpc the client gets each server's state instead.)
import type { McpHub } from "@pure-agent/mcp";
import { safe } from "../common/terminal-text.js";

/** The most characters of a server's error that are said here; /mcp shows more. */
const MAX_ERROR = 200;

/** Calls `say` for each server that has failed, as soon as it has, until all of the start has settled (`started`). */
export function reportFailures(hub: Pick<McpHub, "status" | "onChange">, started: Promise<void>, say: (text: string) => void): void {
  const said = new Set<string>();
  const look = () => {
    for (const { name, state, error = "" } of hub.status()) {
      if (state !== "failed" || said.has(name)) continue;
      said.add(name);
      say(`the MCP server ${name} did not start: ${error.length > MAX_ERROR ? `${safe(error.slice(0, MAX_ERROR))}…` : safe(error)}`);
    }
  };
  const stop = hub.onChange(look);
  look();
  void started.then(stop);
}

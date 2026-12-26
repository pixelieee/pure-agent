// The `mcp_state` lines of --rpc: how each MCP server is, without being asked. They connect while the client works already.
import { emit, type ModeContext } from "./context.js";
import { serverRow } from "./extensions.js";

/** Write a line for every server now, and one whenever a server's state, error or tools change. */
export function reportMcp({ mcp }: Pick<ModeContext, "mcp">): void {
  const said = new Map<string, string>();
  const report = () => {
    for (const def of mcp.set.defs) {
      const { name, state, tools, error } = serverRow(mcp, def);
      if (state === "closed") continue; // pure exits
      const line = { type: "mcp_state", name, state, tools, ...(error ? { error } : {}) };
      const text = JSON.stringify(line);
      if (said.get(name) === text) continue;
      said.set(name, text);
      emit(line);
    }
  };
  report();
  mcp.hub.onChange(report);
}

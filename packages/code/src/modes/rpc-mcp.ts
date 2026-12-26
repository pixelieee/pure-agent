// The MCP servers over --rpc: how they are, approving a project's, changing the user's own in ~/.pure/mcp.json, and
// connecting them again. A project's file is never written, and its servers run only as approved: by the hash of what the
// client was shown.
import { removeServer, saveServer } from "../config/mcp-file.js";
import { userMcpFile } from "../config/mcp.js";
import { pureHome } from "../config/paths.js";
import { isObject } from "../config/settings.js";
import type { ModeContext } from "./context.js";
import { applyMcp, mcpState, notStarted, reloadMcp, serverRow } from "./extensions.js";
import { idsOf, required, type RpcMessage, type RpcRequest, versionFrom } from "./rpc-message.js";

/** The `mcp` line. */
const mcpOf = ({ mcp }: ModeContext) => ({
  type: "mcp",
  file: userMcpFile(pureHome()),
  version: mcp.set.version,
  servers: mcp.set.defs.map((def) => serverRow(mcp, def)),
  problems: mcp.set.diagnostics,
});

/** Start servers, or connect them again. The `mcp` line says how each one is then, also why it failed. */
const connect = ({ mcp }: ModeContext, names: string[]) => Promise.allSettled(names.map((name) => mcp.hub.enable(name)));

/** The name in a line that changes the user's mcp.json. Throws for a server that another file declares over it. */
function nameOf({ mcp }: ModeContext, msg: RpcMessage): string {
  const name = required(msg, "name");
  const def = mcp.set.defs.find((d) => d.name === name);
  if (def?.scope === "user" && def.file !== userMcpFile(pureHome()))
    throw new Error(`the MCP server ${name} is declared in ${def.file}: change it there`);
  return name;
}

/** Go by the changed files. The reply does not wait for the servers: `mcp_state` lines tell how they are. */
function reloaded(ctx: ModeContext) {
  void reloadMcp(ctx);
  return mcpOf(ctx);
}

/** The requests about MCP servers. */
export const MCP_REQUESTS: Record<string, RpcRequest> = {
  mcp: { run: mcpOf },

  reload_mcp: { run: reloaded },

  save_mcp: {
    run(ctx, msg) {
      const [name, { server }] = [nameOf(ctx, msg), msg];
      if (!isObject(server) || !Object.keys(server).length) throw new Error('save_mcp needs an object "server" with the fields to change');
      saveServer(pureHome(), name, server, versionFrom(msg));
      return reloaded(ctx);
    },
  },

  remove_mcp: {
    run(ctx, msg) {
      removeServer(pureHome(), nameOf(ctx, msg), versionFrom(msg));
      return reloaded(ctx);
    },
  },

  approve_mcp: {
    slow: true, // until they have connected or failed
    async run(ctx, msg) {
      const { set } = ctx.mcp;
      const ids = idsOf(msg);
      set.approve(ids);
      const approved = set.defs.filter((d) => d.scope === "project" && ids.includes(d.hash));
      // Not one that the file turns off, nor one that runs already; for one that is connecting, wait for it.
      const waiting = approved.filter((d) => set.status(d) === "starts" && ["off", "connecting"].includes(mcpState(ctx.mcp, d)));
      await connect(
        ctx,
        waiting.map((d) => d.name),
      );
      return mcpOf(ctx);
    },
  },

  revoke_mcp: {
    run(ctx, msg) {
      ctx.mcp.set.revoke(idsOf(msg));
      void applyMcp(ctx);
      return mcpOf(ctx);
    },
  },

  reconnect_mcp: {
    slow: true,
    async run(ctx, msg) {
      const name = required(msg, "name");
      const def = ctx.mcp.set.defs.find((d) => d.name === name);
      if (!def) throw new Error(`no MCP server named "${name}"`);
      const status = ctx.mcp.set.status(def);
      if (status !== "starts") throw new Error(notStarted(name, status));
      await connect(ctx, [name]);
      return mcpOf(ctx);
    },
  },
};

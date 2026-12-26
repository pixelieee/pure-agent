// What the user and the project give the agent besides its tools, over --rpc: the instruction files, the skills, the hooks
// and the MCP servers. Approving a project's hooks or servers lets its programs run, so an approval names what the client
// was shown by its hash, and is refused when that has changed.
import { userMcpFile } from "../config/mcp.js";
import { pureHome } from "../config/paths.js";
import type { ModeContext } from "./context.js";
import { canLoadSkills, hookRow, mcpState, notStarted, reloadMcp, reloadSkills, serverRow } from "./extensions.js";
import { required, type RpcMessage, type RpcRequest } from "./rpc-message.js";

/** The `instructions` line: the files as the next task will have them, without their text. */
async function instructionsOf({ session }: ModeContext) {
  const found = await session.instructionFiles();
  return {
    type: "instructions",
    off: found === undefined,
    files: (found?.files ?? []).map((f) => ({ path: f.path, source: f.scope, bytes: f.bytes, ...(f.truncated ? { truncated: true } : {}) })),
    skipped: found?.skipped ?? [],
  };
}

/** The `skills` line: those found at the start, or at the last reload. */
const skillsOf = (ctx: ModeContext) => ({
  type: "skills",
  skills: ctx.skills.skills.map((s) => ({
    name: s.name,
    description: s.description,
    source: s.scope,
    path: s.dir,
    modelInvocable: s.modelInvocable !== false,
    userInvocable: s.userInvocable,
  })),
  loadable: canLoadSkills(ctx),
  problems: ctx.skills.diagnostics,
});

/** The `hooks` line. */
const hooksOf = (ctx: ModeContext) => ({ type: "hooks", hooks: ctx.hooks.defs.map((def) => hookRow(ctx, def)) });

/** The `mcp` line. */
const mcpOf = ({ mcp }: ModeContext) => ({
  type: "mcp",
  file: userMcpFile(pureHome()),
  servers: mcp.set.defs.map((def) => serverRow(mcp, def)),
  problems: mcp.set.diagnostics,
});

/** The `ids` of an approval. */
function idsOf(msg: RpcMessage): string[] {
  const { ids } = msg;
  if (!Array.isArray(ids) || !ids.length || !ids.every((id) => typeof id === "string"))
    throw new Error(`${String(msg.type)} needs a list "ids" of what to approve`);
  return ids;
}

/** Start servers, or connect them again. The `mcp` line says how each one is then, also why it failed. */
const connect = ({ mcp }: ModeContext, names: string[]) => Promise.allSettled(names.map((name) => mcp.hub.enable(name)));

/** The requests about what the agent is given. Also while a task runs, as the slash commands. */
export const EXTENSION_REQUESTS: Record<string, RpcRequest> = {
  instructions: { run: instructionsOf },

  skills: {
    run(ctx, msg) {
      if (msg.reload !== undefined && typeof msg.reload !== "boolean") throw new Error('"reload" is true or false');
      if (msg.reload) reloadSkills(ctx);
      return skillsOf(ctx);
    },
  },

  hooks: { run: hooksOf },

  approve_hooks: {
    run(ctx, msg) {
      ctx.hooks.approve(idsOf(msg));
      return hooksOf(ctx);
    },
  },

  mcp: { run: mcpOf },

  // Its reply does not wait for the servers: `mcp_state` lines tell how they are.
  reload_mcp: {
    run(ctx) {
      void reloadMcp(ctx);
      return mcpOf(ctx);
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

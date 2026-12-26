// What the user and the project give the agent besides its tools, over --rpc: the instruction files, the skills, the hooks
// and the MCP servers. Approving a project's hooks or servers lets its programs run, so an approval names what the client
// was shown by its hash, and is refused when that has changed.
import path from "node:path";
import { serverEnv } from "@pure-agent/mcp";
import type { ModeContext } from "./context.js";
import { canLoadSkills, mcpState, reloadSkills } from "./extensions.js";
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

/** The `hooks` line: all of each hook that an approval covers, so that a client can show it. */
const hooksOf = ({ hooks, session }: ModeContext) => ({
  type: "hooks",
  hooks: hooks.defs.map((def) => {
    const id = hooks.id(def);
    const scripts = () => hooks.covers(def).map((file) => path.resolve(session.agent.executor.cwd, file));
    return { ...def, ...(id ? { id, scripts: scripts() } : {}), status: hooks.status(def) };
  }),
});

/**
 * The `mcp` line. Of a project's server it has the whole declaration, which came with the repository: every value counts for
 * what runs. Of the user's own servers it does not say what they run: that may hold keys, and needs no approval.
 */
function mcpOf({ mcp }: ModeContext) {
  const live = new Map(mcp.hub.status().map((s) => [s.name, s]));
  return {
    type: "mcp",
    servers: mcp.set.defs.map((def) => {
      const state = mcpState(mcp, def);
      const error = state === "ready" ? undefined : live.get(def.name)?.error;
      const { dropped } = serverEnv(def.config.env, def.scope, {});
      return {
        name: def.name,
        source: def.scope,
        file: def.file,
        transport: def.config.url ? "http" : "stdio",
        state,
        tools: mcp.hub.toolNames(def.name),
        ...(error ? { error } : {}),
        ...(dropped.length ? { droppedEnv: dropped } : {}),
        ...(def.scope === "project" ? { id: def.hash, declaration: def.config, ...hostOf(def.config.url) } : {}),
      };
    }),
  };
}

/** Where an address leads: written, a host may look like another one (`https://good.example@evil.example`, or its letters). */
const hostOf = (url: string | undefined): { host?: string } => (url && URL.canParse(url) ? { host: new URL(url).host } : {});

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
      if (status !== "starts")
        throw new Error(status === "off" ? `the MCP server ${name} is turned off` : `the MCP server ${name} waits for approval`);
      await connect(ctx, [name]);
      return mcpOf(ctx);
    },
  },
};

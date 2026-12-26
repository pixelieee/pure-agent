// The requests of `pure --rpc` that ask about the session or change it: its state, models, saved sessions. Each gets one reply.
// The lines that drive a task (prompt, steer, approve, answer, interrupt) are in rpc.ts. A client writes these lines, so
// every field is checked here.
import path from "node:path";
import { EFFORT_LEVELS, splitModel, type Effort } from "@pure-agent/ai";
import type { ModelEntry } from "../session/model-cache.js";
import { replay, sessionTitle, SessionStore } from "../session/store.js";
import type { ModeContext } from "./context.js";
import { SAFE_MODES } from "./permission-mode.js";

/** A line from the client: a JSON object, its fields not checked yet. */
export type RpcMessage = Record<string, unknown>;

interface RpcRequest {
  /** The reply waits for the network: the lines after it are read meanwhile. */
  slow?: boolean;
  /** The reply; undefined for none. Throws an error with a message for the client. */
  run(ctx: ModeContext, msg: RpcMessage): object | undefined | Promise<object | undefined>;
}

/** A string field that must be there. Throws when it is not, or is blank. */
function required(msg: RpcMessage, field: string): string {
  const v = msg[field];
  if (typeof v !== "string" || !v.trim()) throw new Error(`${String(msg.type)} needs a non-empty string "${field}"`);
  return v;
}

/** The same for a field that may be left out. */
const optional = (msg: RpcMessage, field: string): string | undefined => (msg[field] === undefined ? undefined : required(msg, field));

/** For what changes the agent: not while a task runs on it. */
function idle(ctx: ModeContext): void {
  if (ctx.current) throw new Error("busy");
}

/** The `state` line: what a client shows around the conversation. */
function stateOf(ctx: ModeContext) {
  const { session } = ctx;
  const model = session.modelInfo();
  return {
    type: "state",
    provider: session.providerName,
    model: session.model,
    effort: session.effortUsed,
    mode: ctx.permissionMode,
    session: session.id,
    title: session.title,
    cwd: session.agent.executor.cwd,
    running: ctx.current !== null,
    stats: session.stats(),
    contextWindow: model?.contextWindow ?? null,
  };
}

/** A model for the client's list; what its provider does not say is left out. */
const listed = (m: ModelEntry) => ({
  provider: m.provider,
  id: m.id,
  name: m.name,
  contextWindow: m.contextWindow,
  efforts: m.efforts ?? (m.reasoning === false ? [] : undefined),
});

/** The models for the client. The lists at hand may lack the current provider's, after a switch to it: they are waited for. */
async function allModels({ session }: ModeContext): Promise<ModelEntry[]> {
  const models = await session.models();
  const { providerName } = session;
  return models.some((m) => m.provider === providerName) ? models : [...models, ...(await session.modelsOf(providerName, models))];
}

const REQUESTS: Record<string, RpcRequest> = {
  state: { run: stateOf },

  // For this process only: the user's settings keep their defaults. A mode decides about each call that is checked
  // after it; core checks the calls of a model turn together, so those let through before still run.
  set: {
    run(ctx, msg) {
      const model = optional(msg, "model");
      const effort = optional(msg, "effort");
      const wanted = optional(msg, "mode");
      if (model === undefined && effort === undefined && wanted === undefined) throw new Error('set needs "model", "effort" or "mode"');
      // All checked before anything changes; switchModel throws before it does.
      if (effort !== undefined && !EFFORT_LEVELS.includes(effort as Effort)) throw new Error(`effort is one of ${EFFORT_LEVELS.join(", ")}`);
      if (model !== undefined && /\s/.test(model)) throw new Error("a model id has no spaces");
      if (model !== undefined && !splitModel(model, ctx.session.providers).model) throw new Error(`"model" needs an id after "${model}"`);
      const mode = SAFE_MODES.find((m) => m === wanted);
      if (wanted !== undefined && !mode) throw new Error(`mode is one of ${SAFE_MODES.join(", ")}`);
      if (model !== undefined || effort !== undefined) idle(ctx);
      if (model !== undefined) ctx.session.switchModel(model);
      if (effort !== undefined) ctx.session.setEffort(effort as Effort);
      if (mode) {
        ctx.permissionMode = mode;
        ctx.bypass.on = false; // no mode of --rpc is yolo: after --yolo, protected paths are protected again
      }
      return stateOf(ctx);
    },
  },

  models: { slow: true, run: async (ctx) => ({ type: "models", models: (await allModels(ctx)).map(listed) }) },

  sessions: {
    run({ session }, msg) {
      const cwd = optional(msg, "cwd");
      if (cwd !== undefined && !path.isAbsolute(cwd)) throw new Error('sessions needs an absolute path as "cwd"');
      const store = cwd === undefined ? session.store : new SessionStore(session.store.home, path.resolve(cwd));
      return { type: "sessions", cwd: store.cwd, sessions: store.list() };
    },
  },

  open: {
    async run(ctx, msg) {
      const id = required(msg, "id");
      idle(ctx);
      const { session } = ctx;
      if (session.file) throw new Error("this conversation is kept in its --session file: no other can be opened");
      if (ctx.opt["no-session"]) throw new Error("pure was started with --no-session: no saved session can be opened");
      // The whole id: unlike /resume, no prefix or place in the list, which could name another session by now.
      const meta = session.store.list().find((m) => m.id === id);
      if (!meta) throw new Error(`no saved session "${id}" for this directory`);
      try {
        await session.resume(meta);
      } catch {
        throw new Error(`session ${id} cannot be read`);
      }
      return { type: "opened", state: stateOf(ctx), events: replay(session.agent.log, Infinity, true) };
    },
  },

  rename: {
    run(ctx, msg) {
      const title = sessionTitle(required(msg, "title"));
      const { session } = ctx;
      if (session.id === null || !session.rename(title)) throw new Error("this conversation is not a saved session, so it has no title");
      return stateOf(ctx);
    },
  },

  // A new conversation in a new saved session: SessionEnd runs, and the one before stays as it was.
  reset: {
    async run(ctx, msg) {
      idle(ctx);
      await ctx.session.reset();
      return msg.req === undefined ? undefined : stateOf(ctx); // silent for clients from before `req`
    },
  },
};

/** The request a line's `type` names; undefined when it names none of these. */
export const requestOf = (type: unknown): RpcRequest | undefined =>
  typeof type === "string" && Object.hasOwn(REQUESTS, type) ? REQUESTS[type] : undefined;

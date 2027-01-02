// The requests of `pure --rpc` that ask about the session or change it: its state, models, saved sessions, provider,
// and side questions. Each gets one reply. The requests about the settings are in rpc-settings.ts, those about one
// provider in rpc-providers.ts, those about instruction files, skills, hooks and MCP servers in rpc-extensions.ts,
// those about agents in rpc-agents.ts, those about a swarm's workers in rpc-workers.ts, about background commands in rpc-commands.ts, and
// speech to text in rpc-audio.ts.
// The lines that drive a task (prompt, steer, approve, answer, interrupt) are in rpc.ts. A client writes these lines, so
// every field is checked here.
import path from "node:path";
import { API_NAMES, EFFORT_LEVELS, splitModel, type CustomProvider, type Effort } from "@pure-agent/ai";
import { blocksOf } from "../common/blocks.js";
import { BASE_URL, configureKey, PROVIDER_NAME, type ProviderSetup } from "../config/configure-provider.js";
import { KEY_VARS } from "../config/credentials.js";
import { pureHome } from "../config/paths.js";
import { unusable } from "../config/providers.js";
import type { ModelEntry } from "../session/model-cache.js";
import { applyProviderSetup, useProvider } from "../session/setup-provider.js";
import { nameConversation } from "../session/naming.js";
import { providerProblem } from "../session/no-provider.js";
import { replay, sessionTitle, SessionStore } from "../session/store.js";
import { usageHistory } from "../session/usage-history.js";
import { waitsFor } from "./beside.js";
import type { Answer } from "./late-messages.js";
import { anthropicReady, type ModeContext, needsSetup, noProvider } from "./context.js";
import { SAFE_MODES } from "./permission-mode.js";
import { AUDIO_REQUESTS } from "./rpc-audio.js";
import { AGENT_REQUESTS } from "./rpc-agents.js";
import { contentOf } from "./rpc-content.js";
import { EXTENSION_REQUESTS } from "./rpc-extensions.js";
import { optional, required, type RpcMessage, type RpcRequest } from "./rpc-message.js";
import { providerRequests } from "./rpc-providers.js";
import { searchRequest } from "./rpc-search.js";
import { SETTINGS_REQUESTS } from "./rpc-settings.js";
import { WORKER_REQUESTS } from "./rpc-workers.js";
import { COMMAND_REQUESTS } from "./rpc-commands.js";

/** The "model" of a line, if it has one. */
function modelId(msg: RpcMessage): string | undefined {
  const id = optional(msg, "model");
  if (id && /\s/.test(id)) throw new Error("a model id has no spaces");
  return id;
}

/** For what changes the agent: not while a task runs on it. */
function idle(ctx: ModeContext): void {
  if (ctx.current) throw new Error("busy");
}

/** Throws when no request can go out. */
function withProvider(ctx: ModeContext): void {
  const why = noProvider(ctx);
  if (why) throw new Error(why);
}

/** The `state` line: what a client shows around the conversation. */
export function stateOf(ctx: ModeContext) {
  const { session } = ctx;
  const model = session.modelInfo();
  const none = needsSetup(ctx);
  return {
    type: "state",
    provider: none ? null : session.providerName,
    model: none ? null : session.model,
    problem: providerProblem(session),
    effort: session.effortUsed,
    mode: ctx.approvals.mode,
    session: session.id,
    title: session.title,
    cwd: session.agent.executor.cwd,
    running: ctx.current !== null,
    swarm: session.swarm !== undefined,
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

/**
 * Every provider's models. The lists at hand may lack the current provider's, or those of one set up in this process: these
 * are waited for, or the client could not offer their models. Another one may never answer, so it is not.
 */
async function allModels({ session, typed }: ModeContext): Promise<ModelEntry[]> {
  const models = await session.models();
  const setUp = (name: string) => typed.has(name === "openai" ? KEY_VARS.openai : `providers.${name}`);
  const names = new Set([session.providerName, ...["openai", ...Object.keys(session.providers)].filter(setUp)]);
  const missing = [...names].filter((name) => !models.some((m) => m.provider === name));
  return [...models, ...(await Promise.all(missing.map((name) => session.modelsOf(name, models)))).flat()];
}

/** Whether a provider can be used as things are here. */
const ready = (ctx: ModeContext, name: string): boolean =>
  !unusable(name, { env: ctx.env, providers: ctx.session.providers, anthropic: anthropicReady(ctx) });

/** The key of a `setup` line, as a paste may give it; undefined for none. The errors never show it. */
function keyOf(msg: RpcMessage): string | undefined {
  if (msg.key === undefined) return undefined;
  if (typeof msg.key !== "string") throw new Error('setup needs a string "key"');
  const key = msg.key.replace(/\s+/g, "");
  // Anything else can't go in a request header, and the error about it would show the key.
  if (/[^\x21-\x7e]/.test(key)) throw new Error('"key" has characters that no API key has');
  return key || undefined;
}

/** A `setup` line as the /provider form would give it: an official API, a provider there is, or a new one. */
function setupOf(ctx: ModeContext, msg: RpcMessage): ProviderSetup {
  const { env, session } = ctx;
  const name = required(msg, "provider");
  // null: back to the provider's own API.
  const official = msg.baseURL === null;
  if (official && name !== "openai") throw new Error('"baseURL": null is for openai: its official API');
  const [key, model, api] = [keyOf(msg), modelId(msg), optional(msg, "api")];
  const baseURL = official ? "" : optional(msg, "baseURL");
  if (typeof msg.save !== "boolean") throw new Error('setup needs true or false as "save"');
  if (baseURL && !(BASE_URL.test(baseURL) && URL.canParse(baseURL))) throw new Error('"baseURL" must be an http:// or https:// URL');
  if (api && !Object.hasOwn(API_NAMES, api)) throw new Error(`"api" is one of ${Object.keys(API_NAMES).join(", ")}`);
  const builtin = name === "openai" || name === "anthropic";
  const there = !builtin && Object.hasOwn(session.providers, name) ? session.providers[name] : undefined;
  if (builtin && api) throw new Error(`${name} has its own API: leave out "api", or add the endpoint under another name`);
  if (name === "anthropic" && baseURL) throw new Error('anthropic takes no "baseURL": add the endpoint under another name, with "api":"anthropic"');
  if (there && api && api !== there.api) throw new Error(`the provider ${name} has another API: leave out "api", or use another name`);
  if (!builtin && !there) {
    if (!PROVIDER_NAME.test(name)) throw new Error('"provider" takes letters, digits, - and _, starting with a letter');
    if (!api || !baseURL) throw new Error(`there is no provider ${name} yet: a new one needs "api" and "baseURL"`);
  }
  if (!key && (builtin || there) && !ready(ctx, name)) throw new Error(`${name} needs a "key"`);
  // The TUI's form says that the current key goes to the new address; here nobody would.
  const moved = baseURL || (official && env.OPENAI_BASE_URL);
  if (!key && moved && (builtin || there?.keyEnv)) throw new Error('a new "baseURL" needs its "key"');
  // Nor would anyone say that a new key goes to the address from before.
  if (name === "openai" && key && baseURL === undefined && env.OPENAI_BASE_URL)
    throw new Error('openai has a base URL: say where this "key" goes with "baseURL", or null for the official API');
  return { name, builtin, save: msg.save, key, model, baseURL, ...(there ? {} : { api: api as CustomProvider["api"] | undefined }) };
}

const REQUESTS: Record<string, RpcRequest> = {
  ...SETTINGS_REQUESTS,
  ...EXTENSION_REQUESTS,
  ...providerRequests(stateOf),
  search: searchRequest(),
  ...AUDIO_REQUESTS,
  ...AGENT_REQUESTS,
  ...WORKER_REQUESTS,
  ...COMMAND_REQUESTS,
  state: { run: stateOf },

  // For this process only: the user's settings keep their defaults. A mode decides about the calls that wait for an answer
  // and those checked after it; core checks the calls of a model turn together, so those let through before still run.
  set: {
    async run(ctx, msg) {
      const model = modelId(msg);
      const effort = optional(msg, "effort");
      const wanted = optional(msg, "mode");
      const { swarm } = msg;
      if (model === undefined && effort === undefined && wanted === undefined && swarm === undefined)
        throw new Error('set needs "model", "effort", "mode" or "swarm"');
      // All checked before anything changes; switchModel throws before it does.
      if (effort !== undefined && !EFFORT_LEVELS.includes(effort as Effort)) throw new Error(`effort is one of ${EFFORT_LEVELS.join(", ")}`);
      if (model !== undefined && !splitModel(model, ctx.session.providers).model) throw new Error(`"model" needs an id after "${model}"`);
      const mode = SAFE_MODES.find((m) => m === wanted);
      if (wanted !== undefined && !mode) throw new Error(`mode is one of ${SAFE_MODES.join(", ")}`);
      if (swarm !== undefined && typeof swarm !== "boolean") throw new Error('"swarm" is true or false');
      if (swarm && !ctx.session.canSwarm) throw new Error("this session has no swarm mode");
      if (model !== undefined || effort !== undefined || swarm !== undefined) idle(ctx);
      if (model !== undefined) ctx.session.switchModel(model);
      if (effort !== undefined) ctx.session.setEffort(effort as Effort);
      if (mode) {
        ctx.approvals.mode = mode;
        ctx.bypass.on = false; // no mode of --rpc is yolo: after --yolo, protected paths are protected again
        ctx.approvals.settle();
      }
      if (swarm) ctx.session.startSwarm();
      else if (swarm === false) await ctx.session.stopSwarm();
      return stateOf(ctx);
    },
  },

  models: { slow: true, run: async (ctx) => ({ type: "models", models: (await allModels(ctx)).map(listed) }) },

  // Only whether a key and an address are set: neither is ever shown.
  providers: {
    run(ctx) {
      const { env, session } = ctx;
      return {
        type: "providers",
        providers: [
          { name: "openai", configured: ready(ctx, "openai"), baseURLSet: !!env.OPENAI_BASE_URL },
          { name: "anthropic", configured: ready(ctx, "anthropic"), baseURLSet: !!env.ANTHROPIC_BASE_URL },
          ...Object.keys(session.providers).map((name) => ({ name, configured: ready(ctx, name), baseURLSet: true })),
        ],
      };
    },
  },

  // What /provider and the first-run setup do, in one message.
  setup: {
    run(ctx, msg) {
      const r = setupOf(ctx, msg);
      idle(ctx);
      const { session, shell, env, typed } = ctx;
      const use = (name: string, save: boolean) => useProvider(session, name, save, r.model);
      const deps = { home: pureHome(), shell, env, providers: session.providers, typed };
      let lines: string[];
      let unsaved: string | undefined;
      if (r.name === "anthropic") {
        // Saving also writes a key given earlier for this process only, as for the others.
        const key = r.key ?? (r.save && typed.has("ANTHROPIC_API_KEY") ? env.ANTHROPIC_API_KEY : undefined);
        lines = key ? configureKey(r.name, key, r.save, deps) : [];
        session.forgetModels(r.name, r.save);
        const used = use(r.name, r.save);
        lines.push(...used.lines);
        unsaved = used.unsaved;
      } else
        ({ lines, unsaved } = applyProviderSetup(r, { ...deps, useProvider: use, forgetModels: (name, save) => session.forgetModels(name, save) }));
      for (const line of lines) session.notify(line);
      if (unsaved) throw new Error(`${r.name} is in use, but not saved as the default: ${unsaved}`);
      return stateOf(ctx);
    },
  },

  sessions: {
    run({ session }, msg) {
      const cwd = optional(msg, "cwd");
      if (cwd !== undefined && !path.isAbsolute(cwd)) throw new Error('sessions needs an absolute path as "cwd"');
      const store = cwd === undefined ? session.store : new SessionStore(session.store.home, path.resolve(cwd));
      return { type: "sessions", cwd: store.cwd, sessions: store.list() };
    },
  },

  // What the saved conversations of all projects used. They are read from disk; none is opened.
  usage: {
    slow: true,
    async run({ session }, msg, _late, gone) {
      const { days = 30 } = msg;
      if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 366) throw new Error('"days" is a whole number from 1 to 366');
      return { type: "usage", ...(await usageHistory(session.store.home, days, gone)) };
    },
  },

  open: {
    async run(ctx, msg, late) {
      const id = required(msg, "id");
      idle(ctx);
      const { session } = ctx;
      if (session.file) throw new Error("this conversation is kept in its --session file: no other can be opened");
      if (ctx.opt["no-session"]) throw new Error("pure was started with --no-session: no saved session can be opened");
      // The whole id: unlike /resume, no prefix or place in the list, which could name another session by now.
      const meta = session.store.list().find((m) => m.id === id);
      if (!meta) throw new Error(`no saved session "${id}" for this directory`);
      late.drop();
      try {
        await session.resume(meta);
      } catch {
        throw new Error(`session ${id} cannot be read`);
      }
      return { type: "opened", state: stateOf(ctx), events: replay(session.agent.log, Infinity, true) };
    },
  },

  // A side question; with "steer", an answer at once to a message that the running task then gets as well. With "stream" its
  // words are told as they come.
  aside: {
    slow: true,
    async run(ctx, msg, late, _gone, tell) {
      const { text: content, images } = contentOf(msg);
      withProvider(ctx);
      const line = ({ text, tools }: Answer) => ({ type: "aside", text: text.trim(), tools });
      for (const name of ["steer", "stream"])
        if (msg[name] !== undefined && typeof msg[name] !== "boolean") throw new Error(`"${name}" is true or false`);
      const opts = { images, ...(msg.stream === true && { onText: (delta: string) => tell({ type: "aside_text", delta }) }) };
      if (!msg.steer) return line(await ctx.session.side.ask(content, opts));
      if (!ctx.current) throw new Error("nothing is running");
      ctx.session.withSkill(content); // one that is not there is said now, not after the answer
      // A task that only waits answers at once itself: an answer beside it would be the same one twice.
      const message = blocksOf(content, images);
      const ask = waitsFor(ctx.session)
        ? async () => ({ answer: { text: "", tools: [] }, message })
        : (signal: AbortSignal) => ctx.session.side.reply(content, { ...opts, signal });
      const { steered, ...said } = await late.pass(message, ask);
      return { ...("error" in said ? { type: "error", message: said.error } : line(said.answer)), steered };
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

  // A short name from the model, for a conversation that has none yet.
  name: {
    slow: true,
    async run(ctx) {
      withProvider(ctx);
      return { type: "name", ...(await nameConversation(ctx.session)) };
    },
  },

  // What /compact does. The lines after it wait: a task can't start on a conversation that is being summarized.
  compact: {
    async run(ctx, msg, late, gone) {
      const focus = optional(msg, "focus");
      if (late.waiting) throw new Error("busy");
      idle(ctx);
      withProvider(ctx);
      const rec = await ctx.session.compact(focus, gone);
      if (!rec.ok) throw new Error(rec.error);
      return { type: "compacted", before: rec.tokensBefore, after: rec.tokensAfter, state: stateOf(ctx) };
    },
  },

  // A new conversation in a new saved session: SessionEnd runs, and the one before stays as it was.
  reset: {
    async run(ctx, msg, late) {
      idle(ctx);
      late.drop();
      await ctx.session.reset();
      return msg.req === undefined ? undefined : stateOf(ctx); // silent for clients from before `req`
    },
  },
};

/** The request a line's `type` names; undefined when it names none of these. */
export const requestOf = (type: unknown): RpcRequest | undefined =>
  typeof type === "string" && Object.hasOwn(REQUESTS, type) ? REQUESTS[type] : undefined;

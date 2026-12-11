// AgentSession: the one object every mode drives. It owns the agent and what it is made of (provider, model,
// effort) and where the conversation is kept (a saved session under ~/.pure, or a --session file), so switching
// models, resuming and saving work the same in the TUI, the plain REPL, print, JSON and RPC modes.
import fs from "node:fs";
import {
  createProvider,
  fitEffort,
  resolveModel,
  splitModel,
  type Effort,
  type Env,
  type ModelInfo,
  type Provider,
  type ProviderName,
} from "@pure-agent/ai";
import { Agent, toJSONL, type AgentOptions, type Content, type LogEvent, type Run } from "@pure-agent/core";
import { newId, replay, type SessionMeta, type SessionStore } from "./store.js";

/** A model a picker can offer, with the provider that lists it. */
export type ModelEntry = ModelInfo & { provider: string };

export interface AgentSessionOptions {
  /** What every agent of the session is made with: system prompt, tools, executor or cwd, gate, limits. */
  agent: Omit<AgentOptions, "model" | "effort" | "provider" | "log" | "compat" | "client">;
  provider: ProviderName;
  /** The provider's API, from createProvider(provider, env); undefined for anthropic (the Agent's default). */
  api: Provider | undefined;
  /** Why this provider was chosen ("--provider", "ARK_API_KEY", ...), for /status. */
  providerWhy: string;
  model: string;
  effort: Effort;
  /** Anthropic-compatible mode: send only standard Messages fields. */
  compat: boolean;
  /** Where provider keys and base URLs are read from when switching provider. */
  env: Env;
  /** This directory's saved sessions. */
  store: SessionStore;
  /** --session: the conversation lives in this file instead of the store. */
  file?: string;
  /** A conversation to continue: its log, and its id and creation time in the store when it came from there. */
  resume?: { log: LogEvent[]; id?: string; created?: number; draw?: boolean };
}

export class AgentSession {
  agent: Agent;
  providerName: ProviderName;
  readonly providerWhy: string;
  effort: Effort;
  readonly compat: boolean;
  readonly store: SessionStore;
  readonly file?: string;
  /** The saved session in use; null until the first task of an interactive session (or with --session). */
  id: string | null = null;
  created = Date.now();
  private readonly base: AgentSessionOptions["agent"];
  private readonly env: Env;
  /** A loaded log the front end should draw once (after -c, --resume or /resume). */
  private pendingReplay: LogEvent[] | null = null;
  private catalog: Promise<ModelEntry[]> | null = null;
  private known: ModelEntry[] = [];

  constructor(o: AgentSessionOptions) {
    this.base = o.agent;
    this.env = o.env;
    this.providerName = o.provider;
    this.providerWhy = o.providerWhy;
    this.effort = o.effort;
    this.compat = o.compat;
    this.store = o.store;
    this.file = o.file;
    if (o.resume?.id) [this.id, this.created] = [o.resume.id, o.resume.created ?? Date.now()];
    if (o.resume?.draw) this.pendingReplay = o.resume.log;
    this.agent = this.build(o.model, o.api, o.resume?.log);
  }

  get model(): string {
    return this.agent.model;
  }

  /** `provider/model`, as sessions record it. */
  get label(): string {
    return `${this.providerName}/${this.agent.model}`;
  }

  /** True when the provider is Anthropic in compatible mode, where effort is not sent. */
  get effortOff(): boolean {
    return this.compat && this.providerName === "anthropic";
  }

  private build(model: string, provider: Provider | undefined, log: LogEvent[] | undefined): Agent {
    return new Agent({ ...this.base, model, effort: this.effort, log, compat: this.compat, provider });
  }

  /** Start a task on the current agent. */
  stream(content: Content): Run {
    return this.agent.stream(content);
  }

  /** Write the conversation where it is kept. A failure to write the store is reported, not thrown. */
  save(): void {
    if (this.file) fs.writeFileSync(this.file, toJSONL(this.agent.log));
    else if (this.id) {
      try {
        this.store.save(this.id, this.agent.log, this.label, this.created);
      } catch (err) {
        process.stderr.write(`pure: cannot save the session: ${(err as Error).message}\n`);
      }
    }
  }

  /** The next task starts a new saved session (after /reset, or when an interactive session begins). */
  newSession(): void {
    if (!this.file) [this.id, this.created] = [newId(), Date.now()];
  }

  /** Clear the conversation and start a new saved session. */
  reset(): void {
    this.agent.reset();
    this.newSession();
  }

  /** Save this conversation, then continue a saved one. Throws when its log cannot be read. */
  resume(meta: SessionMeta): void {
    this.save();
    this.agent = this.agent.fork({ log: (this.pendingReplay = this.store.load(meta.id)) });
    [this.id, this.created] = [meta.id, meta.created];
  }

  /** Log events of a conversation just loaded, to draw once; undefined when there is none. */
  replay(): ReturnType<typeof replay> | undefined {
    const events = this.pendingReplay && replay(this.pendingReplay);
    this.pendingReplay = null;
    return events ?? undefined;
  }

  /** The same conversation on another agent, from the next task. */
  private reconfigure(o: { model?: string; effort?: Effort }): void {
    this.agent = this.agent.fork({ ...o, log: this.agent.log });
  }

  /**
   * /model <id> or <provider>/<id>: the same conversation, from the next task. `fresh` builds a new provider
   * even for the current one (after a key was given). Throws with a message for the user.
   */
  switchModel(arg: string, fresh = false): void {
    const { provider: given, model: id } = splitModel(arg);
    const name = given ?? this.providerName;
    if (!id) throw new Error("which model? /model <id> or <provider>/<id>");
    if (!fresh && name === this.providerName) return this.reconfigure({ model: this.providerName === "anthropic" ? resolveModel(id) : id });
    // createProvider gives undefined for anthropic: the Agent's own default then applies.
    const next = createProvider(name, this.env);
    this.agent = new Agent({
      ...this.base,
      executor: this.agent.executor,
      model: name === "anthropic" ? resolveModel(id) : id,
      effort: this.effort,
      log: this.agent.log,
      compat: this.compat,
      provider: next,
    });
    this.providerName = name;
  }

  /** Set the effort; a level the model doesn't take becomes the nearest one it does. Returns the level used. */
  setEffort(level: Effort): Effort {
    this.effort = fitEffort(level, this.modelInfo()?.efforts);
    this.reconfigure({ effort: this.effort });
    return this.effort;
  }

  /** Forget the model lists, so the next models() asks the providers again (after a key was added). */
  forgetModels(): void {
    this.catalog = null;
  }

  /**
   * The models of the current provider and of Ark and OpenAI when their keys are set, for the model picker and
   * the status line's context share. Fetched once, in the background; a provider that fails to answer is left out.
   */
  models(): Promise<ModelEntry[]> {
    const names = [this.providerName, ...(["ark", "openai"] as const).filter((n) => n !== this.providerName)];
    this.catalog ??= Promise.all(
      names.map(async (name) => {
        try {
          const p = name === this.providerName ? this.agent.provider : createProvider(name, this.env);
          return ((await p?.listModels?.(AbortSignal.timeout(15_000))) ?? []).map((m): ModelEntry => ({ ...m, provider: name }));
        } catch {
          return [];
        }
      }),
    ).then((lists) => (this.known = lists.flat()));
    return this.catalog;
  }

  /** What the lists say about the current model, once they are in. */
  modelInfo(): ModelEntry | undefined {
    return this.known.find((m) => m.provider === this.providerName && m.id === this.agent.model);
  }
}

// AgentSession: the one object every mode drives. It owns the agent and what it is made of (provider, model,
// effort) and where the conversation is kept (a saved session under ~/.pure, or a --session file), so switching
// models, resuming and saving work the same in the TUI, the plain REPL, print, JSON and RPC modes.

import {
  AnthropicProvider,
  createProvider,
  fitEffort,
  resolveModel,
  splitModel,
  type CustomProviders,
  type Effort,
  type Env,
  type Provider,
  type ProviderName,
} from "@pure-agent/ai";
import {
  addUsage,
  Agent,
  BackgroundCommands,
  coreTools,
  emptyUsage,
  joinBackgrounds,
  spentBy,
  toJSONL,
  usageOf,
  type AgentOptions,
  type CompactionRecord,
  type Content,
  type Envelope,
  type Instructions,
  type LogEvent,
  type Run,
  type Skill,
  type Tool,
  type Usage,
} from "@pure-agent/core";
import { inputTurn } from "../common/input-turn.js";
import { replaceFile } from "../common/replace-file.js";
import { strayPrefix, unusable } from "../config/providers.js";
import type { ConfigNotes } from "../config/settings.js";
import type { ModelEntry } from "./model-cache.js";
import { ModelLists } from "./model-lists.js";
import { cutNotice } from "./saved-log.js";
import { SideQuestions } from "./side-questions.js";
import { stepSaver, type StepSaver } from "./step-saver.js";
import { withSkill } from "./skill-prompt.js";
import { newId, replay, type SessionMeta, type SessionStore } from "./store.js";
import type { PastWorkers } from "./swarm-earlier.js";
import type { Swarm } from "./swarm.js";
import { swarmFolder, SwarmMode } from "./swarm-mode.js";
import { NoProvider } from "./no-provider.js";

/**
 * From this size of a conversation on (tokens) the model's window is looked up, as automatic compaction needs it: a window
 * of 32,000 is nearly due then. A shorter task needs no model list, and most are.
 */
const LARGE = 16_000;

/** All input tokens, those read from and written to the prompt cache included. */
const inputOf = (u: Usage): number => u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
/** How full the context was: the size of a request and its answer. */
const contextOf = (u: Usage): number => inputOf(u) + u.outputTokens;

type AgentSessionAgentOptions = Omit<AgentOptions, "model" | "effort" | "provider" | "log" | "compat" | "client">;

/**
 * Narrow construction-time view of an AgentSession passed to the `agent` factory.
 * Call `agent()` only from runtime callbacks (tools, hooks); reading it during construction throws.
 */
export interface SessionHandle {
  /** Current saved session id, or null until assigned. Safe to call during and after construction. */
  id(): string | null;
  /** Live Agent instance; throws if called before AgentSession construction finishes. */
  agent(): Agent;
  /** Emit a notice through the session's active notification handler. */
  notify(text: string): void;
}

/** Makes a session's swarm, receiving the live AgentSession so callers need not close over a late-assigned variable. */
export type SessionSwarm = (dir: string, past: PastWorkers, session: AgentSession) => { swarm: Swarm; tools: Tool[] };

export interface AgentSessionOptions {
  /** What every agent of the session is made with: system prompt, tools, executor or cwd, gate, limits. May be a factory receiving a SessionHandle. */
  agent: AgentSessionAgentOptions | ((session: SessionHandle) => AgentSessionAgentOptions);
  provider: ProviderName;
  /** The provider's API, from createProvider(provider, env); undefined for anthropic (the Agent's default). */
  api: Provider | undefined;
  /** Why this provider was chosen ("--provider", "OPENAI_API_KEY", ...), for /status. */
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
  /** Where the model lists are kept between runs, so /model opens at once (refreshed in the background). */
  modelCache?: string;
  /** The user's own providers, from their settings. */
  providers?: CustomProviders;
  /** What the settings files say besides: a provider with a mistake in its entry is none, but its name is known. */
  notes?: ConfigNotes;
  /** A conversation to continue: its log, and its id and creation time in the store when it came from there. */
  resume?: { log: LogEvent[]; id?: string; created?: number; draw?: boolean };
  /**
   * Tools to declare to the model directly, asked for once, just before the first task: MCP servers with
   * `exposure: "direct"` that are connected by then (McpHub.directTools). Later ones stay deferred.
   */
  direct?: () => Tool[];
  /** What the next task's agent has otherwise than the one before, such as MCP tools once there are some. Asked before each. */
  renew?: (session: AgentSession) => Partial<AgentOptions> | undefined;
  /** The background commands of the session, whose tools are among the agent's. Absent: a command ends with its call. */
  commands?: BackgroundCommands;
  /** Makes the swarm for /swarm, --swarm and --rpc. Absent: the session has no swarm mode. */
  swarm?: SessionSwarm;
  /** The prompts come from another agent, not a person (a swarm's worker): "/skill:name" in one is plain text. */
  worker?: boolean;
}

export class AgentSession {
  agent: Agent;
  providerName: ProviderName;
  readonly providerWhy: string;
  /** The level asked for; `effortUsed` is what the current model gets. */
  effort: Effort;
  readonly compat: boolean;
  readonly store: SessionStore;
  readonly file?: string;
  /** The saved session in use; null until the first task of an interactive session (or with --session). */
  id: string | null = null;
  created = Date.now();
  /** Tells the user of a save that failed, or of a conversation that moved to a new session: on stderr, in the TUI as a note. */
  notify: (text: string) => void = (text) => void process.stderr.write(`pure: ${text}\n`);
  /** Tells the user, once in a task, that it can't be saved as it goes on. By default as `notify`. */
  notSaved: (text: string) => void = (text) => this.notify(text);
  /** Resolves once the input that came in during a save has been handled. The TUI sets its own, as its keys take longer. */
  inputRead: () => Promise<void> = inputTurn;
  /** The commands that go on beside the agent's turns; those of the conversation before ended with it. */
  readonly commands?: BackgroundCommands;
  /** The conversation was opened from a log, and what that says of its background commands has not been looked at. */
  private opened: boolean;
  private readonly swarmMode?: SwarmMode;
  private readonly worker: boolean;
  private readonly base: AgentSessionAgentOptions;
  /** The session's keys and base URLs; /provider adds to them. */
  readonly env: Env;
  private readonly sessionOnly = new Set<string>();
  /** The user's own providers; /provider adds to them. */
  providers: CustomProviders;
  private readonly notes?: ConfigNotes;
  /** A loaded log the front end should draw once (after -c, --resume or /resume). */
  private pendingReplay: LogEvent[] | null = null;
  private readonly lists: ModelLists;
  /** The effort the agent was made with. */
  private sentEffort: Effort;
  /** Tasks and compactions that go on: the agent can't be replaced meanwhile. */
  private busy = 0;
  /** AgentSessionOptions.direct, until the first task takes it. */
  private direct?: () => Tool[];
  private readonly renew: AgentSessionOptions["renew"];

  constructor(o: AgentSessionOptions) {
    this.commands = o.commands;
    this.opened = o.resume !== undefined;
    this.env = o.env;
    this.direct = o.direct;
    this.renew = o.renew;
    const makeSwarm = o.swarm;
    if (makeSwarm)
      this.swarmMode = new SwarmMode(
        (dir, past) => makeSwarm(dir, past, this),
        (text) => this.notify(text),
      );
    this.worker = o.worker === true;
    this.providers = { ...o.providers };
    this.notes = o.notes;
    this.providerName = o.provider;
    this.providerWhy = o.providerWhy;
    this.effort = this.sentEffort = o.effort;
    this.compat = o.compat;
    this.store = o.store;
    this.file = o.file;
    if (o.resume?.id) [this.id, this.created] = [o.resume.id, o.resume.created ?? Date.now()];
    if (o.resume?.draw) this.pendingReplay = o.resume.log;
    this.lists = new ModelLists(o.modelCache, o.env, () => ({
      name: this.providerName,
      provider: this.agent.provider,
      custom: this.providers,
      // Not of a provider with settings for this session only, as others may share its key. A worker is not told which those are.
      keep: !this.worker && !this.hasTemporaryProvider,
    }));
    let ready = false;
    const handle: SessionHandle = {
      id: () => this.id,
      agent: () => {
        if (!ready) throw new Error("AgentSession is still initializing");
        return this.agent;
      },
      notify: (text) => this.notify(text),
    };
    const agent = typeof o.agent === "function" ? o.agent(handle) : o.agent;
    this.base = {
      ...agent,
      background: o.commands,
      // The window comes from the model lists, which may arrive after the agent is made: asked for at each request.
      compaction: agent.compaction === false ? false : { ...agent.compaction, contextWindow: () => this.modelInfo()?.contextWindow },
    };
    this.agent = this.build(o.model, o.api, o.resume?.log);
    this.lists.recall(o.model);
    this.fitAgent();
    ready = true;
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

  /** The effort sent: the level asked for, or the nearest one that the lists say the current model takes. */
  get effortUsed(): Effort {
    return fitEffort(this.effort, this.modelInfo()?.efforts);
  }

  /** Run SessionEnd hooks (at most 1.5 s). Return the save result, or undefined if they added nothing. */
  async end(reason: string): Promise<boolean | undefined> {
    return (await this.close(reason)) ? this.save() : undefined;
  }

  /** The same without the save. Returns whether the hooks added something. */
  private async close(reason: string): Promise<boolean> {
    await Promise.all([this.swarmMode?.close(), this.commands?.close()]);
    if (reason !== "exit") this.commands?.reopen(); // for the next conversation, or this one when that can't be read
    const before = this.agent.log.length;
    await this.agent.end(reason);
    return this.agent.log.length > before;
  }

  /**
   * Before the first task: add the direct tools to this agent and to every agent the
   * session makes later. Once; with none there yet, later tasks try again until the model has answered, or `last`.
   */
  private declareDirect(last = false): void {
    const tools = this.direct?.() ?? [];
    if (last || tools.length) this.direct = undefined;
    if (!tools.length) return;
    this.base.tools = [...(this.base.tools ?? coreTools), ...tools];
    this.agent = this.agent.continueWith({ tools: this.base.tools });
  }

  private build(model: string, provider: Provider | undefined, log: LogEvent[] | undefined): Agent {
    return new Agent({ ...this.base, model, effort: this.effort, log, compat: this.compat, provider });
  }

  /**
   * Turn swarm mode on for this conversation: the lead's tools replace the `agent` tool, and the model is told.
   * Not while a task runs. Later calls return the same swarm.
   */
  startSwarm(): Swarm {
    if (this.swarm) return this.swarm;
    if (!this.swarmMode) throw new Error("this session has no swarm mode");
    this.declareDirect(true); // or it would put the plain tools back later
    const { swarm, tools } = this.swarmMode.start(this.agent.log, swarmFolder(this));
    const own = (this.base.tools ?? coreTools).filter((t) => !tools.some((x) => x.name === t.name));
    this.agent = this.agent.continueWith({ tools: [...own, ...tools], background: this.commands ? joinBackgrounds(swarm, this.commands) : swarm });
    return swarm;
  }

  /** The swarm while swarm mode is on; it lasts until the conversation ends, or stopSwarm(). */
  get swarm(): Swarm | undefined {
    return this.swarmMode?.swarm;
  }

  /** Whether swarm mode can be turned on: not in a swarm's worker. */
  get canSwarm(): boolean {
    return this.swarmMode !== undefined;
  }

  /**
   * Turn swarm mode off: the agent gets its own tools back, and the next task tells the model. Not while a task runs.
   * In a saved conversation the workers keep theirs, for the next startSwarm().
   */
  async stopSwarm(): Promise<void> {
    if (!this.swarmMode?.swarm) return;
    await this.swarmMode.close();
    this.swarmMode.off();
    this.agent = this.agent.continueWith({ tools: this.base.tools ?? coreTools, background: this.commands });
  }

  /** What the next conversation's agent is made with, as a fork has no background work: without the swarm, when there was one. */
  private forNext(): Partial<AgentOptions> {
    return { background: this.commands, ...(this.swarmMode?.leave() ? { tools: this.base.tools ?? coreTools } : {}) };
  }

  /** A run's events, with the conversation saved after its prompt and at each step. */
  private async *saving(run: Run, saver: StepSaver): AsyncGenerator<Envelope> {
    for await (const env of run) {
      yield env;
      if (env.event.type === "model_response") {
        this.direct = undefined;
        this.learnWindow(contextOf(usageOf(env.event.message))); // a sub-agent's too
      }
      // It may go by a kept window that is too small.
      if (env.event.type === "compaction_start") this.lists.learn();
      saver.onEvent(env);
    }
  }

  /**
   * Start a task on the current agent. The conversation is saved as far as the returned run's events are read, and before
   * a call that may change something, also when they are not (see stepSaver).
   */
  stream(content: Content): Run {
    this.declareDirect();
    const other = this.renew?.(this);
    if (other) {
      Object.assign(this.base, other);
      this.agent = this.agent.continueWith(other);
    }
    this.learnWindow(this.stats().context);
    this.fitAgent();
    // Also in a session that has no such commands: what the log says of one that runs is no longer so.
    const cutOff = this.opened ? (this.commands ?? new BackgroundCommands()).cutOff(this.agent.log) : undefined;
    this.opened = false;
    if (cutOff) this.agent.notice(cutOff.content, cutOff.source);
    const news = this.swarmMode?.notice(this.agent.log);
    if (news) this.agent.notice(news, "swarm");
    const { agent } = this;
    const saver = stepSaver(agent, {
      write: (log) => {
        if (agent === this.agent && this.write(log, true)) this.nameSaved();
      },
      failed: (err) => this.notSaved(`cannot save the conversation: ${(err as Error).message}. The task goes on, and pure tries again at each step.`),
      inputRead: () => this.inputRead(),
    });
    const run = agent.stream(this.withSkill(content), { beforeTools: saver.beforeTools });
    this.busy++;
    const over = () => void this.busy--;
    run.result.then(over, over);
    /** A message for the running task may name a skill too. Throws, and sends nothing, when there is none of that name. */
    const send: Run["send"] = (input) => run.send(input.type === "steer" ? { ...input, content: this.withSkill(input.content) } : input);
    return { send, result: run.result, [Symbol.asyncIterator]: () => this.saving(run, saver) };
  }

  /** Side questions to this session's agent. */
  readonly side = new SideQuestions(() => {
    if (!this.busy) this.fitAgent();
    return this.agent;
  });

  /**
   * /compact: summarize the conversation so far and go on from the summary, the user's messages and its recent
   * part; saved at once. `focus` says what the summary should keep; `signal` gives it up. Throws with a message for the user.
   */
  async compact(focus?: string, signal?: AbortSignal): Promise<CompactionRecord> {
    if (!this.agent.log.some((e) => e.type === "model_response")) throw new Error("nothing to compact yet");
    this.fitAgent();
    this.busy++;
    const rec = await this.agent.compact({ ...(focus?.trim() ? { instructions: focus.trim() } : {}), signal }).finally(() => this.busy--);
    this.save();
    return rec;
  }

  /** The instruction files as the next task will have them, read anew; undefined when this session reads none. */
  async instructionFiles(): Promise<Instructions | undefined> {
    return this.base.instructions?.(this.agent.executor);
  }

  /** The skills of this session, as given to its agents. */
  get skills(): readonly Skill[] {
    return this.agent.skills;
  }

  /** Change the skills: later agents get them too, the model hears of the change before its next turn. */
  setSkills(skills: Skill[]): void {
    this.base.skills = skills;
    this.agent.setSkills(skills);
  }

  /** "/skill:name args" as the user's first text: the skill's instructions go with it. Throws for an unknown skill. */
  withSkill(content: Content): Content {
    return this.worker ? content : withSkill(content, this.agent.skills);
  }

  /** A /rename before the session's first save: applied when it is saved. */
  private pendingName: string | null = null;

  /**
   * Name this conversation in the saved-session list (/resume, the start card) instead of its first prompt.
   * Before the first task the name waits for the first save. False with --session (a file has no list entry).
   */
  rename(title: string): boolean {
    if (this.file) return false;
    if (this.id && this.store.rename(this.id, title)) return true;
    this.pendingName = title;
    return true;
  }

  /** The name that a conversation of this directory was given; undefined while it goes by its first prompt. */
  nameOf(id: string): string | undefined {
    if (id === this.id && this.pendingName !== null) return this.pendingName;
    const meta = this.store.meta(id);
    return meta?.named ? meta.title : undefined;
  }

  /** What the saved-session list calls this conversation: its name, or its first prompt. "" until it has either. */
  get title(): string {
    return this.pendingName ?? (this.id ? this.store.meta(this.id)?.title : undefined) ?? "";
  }

  /**
   * Return whether the conversation was written. A failure to write the store is reported, not thrown. When another
   * pure saved the same session since this one loaded or saved it, this conversation becomes a new session
   * instead of overwriting those turns, and the user is told once.
   */
  save(): boolean {
    if (this.file) {
      this.write(this.agent.log, false);
      return true;
    }
    let saved = false;
    try {
      saved = this.write(this.agent.log, false);
      this.nameSaved();
    } catch (err) {
      this.notify(`cannot save the session: ${(err as Error).message}`);
    }
    return saved;
  }

  /** Write the log to its file or to the store; false when it has neither, or no events. Throws when it can't. */
  private write(log: LogEvent[], midTask: boolean): boolean {
    if (this.file) {
      // A worker's log is pure's own file; any other --session file is the user's, with the mode they give it.
      replaceFile(this.file, Buffer.from(toJSONL(log), "utf8"), { ...(this.worker ? { mode: 0o600 } : {}), orInPlace: !midTask });
      this.swarm?.saved(log);
      return true;
    }
    if (!this.id || !log.length) return false;
    if (!this.store.save(this.id, log, this.label, this.created, midTask)) {
      let nextId = newId();
      while (!this.store.save(nextId, log, this.label, this.created, midTask)) nextId = newId();
      const [was, from] = [this.id, swarmFolder(this)!];
      this.id = nextId;
      this.swarmMode?.move(log, from, swarmFolder(this)!);
      this.notify(`session ${was} was changed by another pure; this conversation continues as session ${this.id}`);
    }
    this.swarm?.saved(log);
    return true;
  }

  /** Give the session, now that it is saved, the name /rename gave it before. */
  private nameSaved(): void {
    if (this.id && this.pendingName && this.store.rename(this.id, this.pendingName)) this.pendingName = null;
  }

  /** The next task starts a new saved session (after /new, or when an interactive session begins). */
  newSession(): void {
    if (!this.file) [this.id, this.created] = [newId(), Date.now()];
    this.pendingName = null;
  }

  /** End the conversation and start a new one, kept as a new saved session. */
  async reset(): Promise<void> {
    await this.end("clear");
    this.agent = this.agent.fork(this.forNext()); // a fresh agent: the skills listing and tool follow the current set
    this.opened = false;
    // A saved conversation stays as it was and the new one gets its own id; one that wasn't saved still isn't.
    if (this.id) this.newSession();
  }

  /** End and save this conversation, then continue a saved one. Throws, with nothing changed, when its log cannot be read. */
  async resume(meta: SessionMeta): Promise<void> {
    const load = () => this.store.load(meta.id, () => this.notify(cutNotice(`session ${meta.id}`)));
    // The open session is loaded after the save: loading marks what another pure wrote as seen, and the save would drop it.
    const again = meta.id === this.id;
    const other = again ? this.store.check(meta.id) : load();
    const turns = this.agent.log.slice();
    await this.close("resume");
    // When another pure went on from all of this, a hook's event is no reason for a copy.
    if (!again || !this.store.wentOn(meta.id, turns)) this.save();
    const log = other ?? load();
    this.agent = this.agent.fork({ ...this.forNext(), log: (this.pendingReplay = log) });
    this.opened = true;
    [this.id, this.created] = [meta.id, meta.created];
    this.pendingName = null; // it was for the conversation before
  }

  /** Log events of a conversation just loaded, to draw once; undefined when there is none. */
  replay(): ReturnType<typeof replay> | undefined {
    const events = this.pendingReplay && replay(this.pendingReplay);
    this.pendingReplay = null;
    return events ?? undefined;
  }

  /** The same conversation on another agent, from the next task. */
  private reconfigure(o: { model?: string; provider?: Provider }): void {
    this.agent = this.agent.continueWith(o);
    this.lists.recall(this.agent.model);
    this.fitAgent();
  }

  /** Give the agent the effort to send. Also before a task: the lists may have come since the model was picked. */
  private fitAgent(): void {
    if (this.sentEffort === this.effortUsed) return;
    this.sentEffort = this.effortUsed;
    this.agent = this.agent.continueWith({ effort: this.sentEffort });
  }

  /**
   * /model <id> or <provider>/<id>: the same conversation, from the next task. `fresh` builds a new provider
   * even for the current one (after a key was given). Throws with a message for the user.
   */
  switchModel(arg: string, fresh = false): void {
    const { provider: given, model: id } = splitModel(arg, this.providers);
    const name = given ?? this.providerName;
    if (!id) throw new Error("which model? /model <id> or <provider>/<id>");
    const none = this.agent.provider instanceof NoProvider;
    if (none && !given) throw new Error(`no provider is in use: name it too, as in <provider>/${id}`);
    const has = { env: this.env, providers: this.providers, notes: this.notes };
    const stray = given ? undefined : strayPrefix(id, name, has);
    if (stray) throw new Error(stray);
    if (!fresh && !none && name === this.providerName) return this.reconfigure({ model: this.providerName === "anthropic" ? resolveModel(id) : id });
    const gap = unusable(name, has);
    if (gap) throw new Error(`the ${name} provider can't be used: ${gap.why}`);
    // createProvider gives undefined for anthropic: build the Agent's default here, or the fork keeps the old provider.
    const provider = createProvider(name, this.env, this.providers) ?? new AnthropicProvider({ compat: this.compat });
    this.providerName = name;
    this.reconfigure({ model: name === "anthropic" ? resolveModel(id) : id, provider });
  }

  /** Use no provider until switchModel() names one. `none` says why, and `provider` and `model` are what was chosen. */
  useNone({ provider, model, none }: { provider: ProviderName; model: string; none: NoProvider }): void {
    this.providerName = provider;
    this.reconfigure({ model, provider: none });
  }

  /** Set the effort. Returns the level used: the nearest one the model takes. `level` counts again with another model. */
  setEffort(level: Effort): Effort {
    this.effort = level;
    this.fitAgent();
    return this.effortUsed;
  }

  /**
   * What this conversation has used, from its log: tasks, model turns, tokens (input counts cache reads and
   * writes), and the size of the last request, which is how full the context is.
   */
  stats(): { tasks: number; turns: number; input: number; output: number; cacheRead: number; context: number } {
    const spent = emptyUsage();
    const n = { tasks: 0, turns: 0, context: 0 };
    for (const e of this.agent.log) {
      spentBy(e, spent);
      if (e.type === "done") {
        n.tasks++;
        for (const child of e.children ?? []) addUsage(child.usage, spent);
      }
      if (e.type !== "model_response") continue;
      n.turns++;
      n.context = contextOf(usageOf(e.message));
    }
    return { ...n, input: inputOf(spent), output: spent.outputTokens, cacheRead: spent.cacheReadTokens };
  }

  /** Get to know the provider's windows once a conversation is large. They count from the next request after the answer. */
  private learnWindow(context: number): void {
    if (context >= LARGE) this.lists.learn();
  }

  /** Keep model and effort changes in memory while the session has temporary provider settings. */
  get hasTemporaryProvider(): boolean {
    return this.sessionOnly.size > 0;
  }

  /** Refresh after setup. While any provider has session-only settings, no list goes to the disk cache: others may share its key. */
  forgetModels(name: string, save: boolean): void {
    if (save) this.sessionOnly.delete(name);
    else this.sessionOnly.add(name);
    this.lists.forget();
    this.lists.recall(this.agent.model);
  }

  /** The models that can be picked (see ModelLists.all). */
  models(): Promise<ModelEntry[]> {
    return this.lists.all();
  }

  /** One provider's models (see ModelLists.of). */
  modelsOf(provider: string, from?: ModelEntry[]): Promise<ModelEntry[]> {
    return this.lists.of(provider, from);
  }

  /** The current provider for a request of another kind: what it learns there about a model does not change the agent's. */
  providerBeside(): Provider {
    if (this.agent.provider instanceof NoProvider) return this.agent.provider;
    return createProvider(this.providerName, this.env, this.providers) ?? this.agent.provider;
  }

  /** What the lists say about a model, the current one by default, once they are in. */
  modelInfo(provider = this.providerName, id = this.agent.model): ModelEntry | undefined {
    return this.lists.info(id, provider);
  }
}

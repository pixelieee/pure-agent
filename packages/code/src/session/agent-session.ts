// AgentSession: the one object every mode drives. It owns the agent and what it is made of (provider, model,
// effort) and where the conversation is kept (a saved session under ~/.pure, or a --session file), so switching
// models, resuming and saving work the same in the TUI, the plain REPL, print, JSON and RPC modes.
import fs from "node:fs";
import path from "node:path";
import {
  AnthropicProvider,
  createProvider,
  fitEffort,
  hasKey,
  isNotice,
  resolveModel,
  splitModel,
  type CustomProviders,
  type Effort,
  type Env,
  type Provider,
  type ProviderName,
  type TextBlock,
} from "@pure-agent/ai";
import {
  addUsage,
  Agent,
  coreTools,
  emptyUsage,
  skillText,
  spentBy,
  toJSONL,
  type AgentEvent,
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
import { closestOf } from "../common/closest.js";
import { replaceFile } from "../common/replace-file.js";
import { cacheKey, readModelCache, writeModelCache, type ModelEntry } from "./model-cache.js";
import { cutNotice, lastCalls } from "./saved-log.js";
import { SideQuestions } from "./side-questions.js";
import { newId, replay, type SessionMeta, type SessionStore } from "./store.js";
import type { Swarm } from "./swarm.js";
import { type MakeSwarm, SwarmMode } from "./swarm-mode.js";

/** A provider's answer about its models: its list, or the cached one when it gave none. */
type Answer = { list: ModelEntry[]; failed?: boolean };

/** All input tokens, those read from and written to the prompt cache included. */
const inputOf = (u: Usage): number => u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;

export interface AgentSessionOptions {
  /** What every agent of the session is made with: system prompt, tools, executor or cwd, gate, limits. */
  agent: Omit<AgentOptions, "model" | "effort" | "provider" | "log" | "compat" | "client">;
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
  /** A conversation to continue: its log, and its id and creation time in the store when it came from there. */
  resume?: { log: LogEvent[]; id?: string; created?: number; draw?: boolean };
  /**
   * Tools to declare to the model directly, asked for once, just before the first task: MCP servers with
   * `exposure: "direct"` that are connected by then (McpHub.directTools). Later ones stay deferred.
   */
  direct?: () => Tool[];
  /** Makes the swarm for /swarm, --swarm and --rpc. Absent: the session has no swarm mode. */
  swarm?: MakeSwarm;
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
  /**
   * Tells the user something about saving: a save that failed, or a conversation that moved to a new session.
   * stderr by default; the TUI shows it as a note.
   */
  notify: (text: string) => void = (text) => void process.stderr.write(`pure: ${text}\n`);
  private readonly swarmMode?: SwarmMode;
  private readonly worker: boolean;
  private readonly base: AgentSessionOptions["agent"];
  /** The session's keys and base URLs; /provider adds to them. */
  readonly env: Env;
  private readonly modelCache?: string;
  private readonly sessionOnly = new Set<string>();
  /** The user's own providers; /provider adds to them. */
  providers: CustomProviders;
  /** A loaded log the front end should draw once (after -c, --resume or /resume). */
  private pendingReplay: LogEvent[] | null = null;
  private catalog: Promise<ModelEntry[]> | null = null;
  private catalogGeneration = 0;
  private known: ModelEntry[] = [];
  /** Each provider's own answer to the last models() call: its list, or the cached one when it gave none. */
  private asked = new Map<string, Promise<Answer>>();
  /** Counts the times that lists were put together: only the last one is published. */
  private round = 0;
  /** The providers that failed to answer. */
  private failed = new Set<string>();
  /** The effort the agent was made with. */
  private sentEffort: Effort;
  /** Tasks and compactions that go on: the agent can't be replaced meanwhile. */
  private busy = 0;
  /** AgentSessionOptions.direct, until the first task takes it. */
  private direct?: () => Tool[];

  constructor(o: AgentSessionOptions) {
    this.base = {
      ...o.agent,
      // The window comes from the model lists, which may arrive after the agent is made: asked for at each request.
      compaction: o.agent.compaction === false ? false : { ...o.agent.compaction, contextWindow: () => this.modelInfo()?.contextWindow },
    };
    this.env = o.env;
    this.direct = o.direct;
    if (o.swarm) this.swarmMode = new SwarmMode(o.swarm, (text) => this.notify(text));
    this.worker = o.worker === true;
    this.modelCache = o.modelCache;
    this.providers = { ...o.providers };
    this.providerName = o.provider;
    this.providerWhy = o.providerWhy;
    this.effort = this.sentEffort = o.effort;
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
    await this.swarmMode?.close();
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
    const { file, id, store } = this;
    const { swarm, tools } = this.swarmMode.start(file ? `${path.resolve(file)}.swarm` : id ? path.join(store.dir, `${id}.swarm`) : undefined);
    const own = (this.base.tools ?? coreTools).filter((t) => !tools.some((x) => x.name === t.name));
    this.agent = this.agent.continueWith({ tools: [...own, ...tools], background: swarm });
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
    this.agent = this.agent.continueWith({ tools: this.base.tools ?? coreTools, background: undefined });
  }

  /** What the next conversation's agent is made with: without the swarm, when there was one. */
  private withoutSwarm(): Partial<AgentOptions> {
    return this.swarmMode?.leave() ? { tools: this.base.tools ?? coreTools } : {};
  }

  /**
   * A run's events, with the conversation saved after its prompt and after each step, so that little is lost if the
   * process is killed. A step with a call that may change something is also saved before its results are in: whoever goes
   * on with the conversation must know that the call was made (see readLog).
   */
  private async *saving(run: Run, agent: Agent): AsyncGenerator<Envelope> {
    // An answer without calls ends the task, which saves it.
    const calling = (e: AgentEvent) => e.type === "model_response" && e.message.content.some((b) => b.type === "tool_use");
    const due = (e: AgentEvent) => e.type === "user" || e.type === "tool_result" || calling(e);
    const changes = (name: string) => (agent.tools.find((t) => t.name === name)?.permission ?? "read") !== "read";
    let saved = 0;
    let savedStep = 0;
    for await (const env of run) {
      yield env;
      if (env.event.type === "model_response") this.direct = undefined;
      if (env.agent !== agent.name || !due(env.event) || agent !== this.agent) continue;
      const { log } = agent;
      // The log may be ahead of the events: calls answered together are all in it by the first one's event, and saved once.
      const n = log.filter(due).length;
      if (n === saved) continue;
      const { calls, open } = lastCalls(log);
      const step = log.filter(calling).length;
      // Between its beginning and its end a step is not saved again; one that only reads can be done again, and waits for its end.
      if (open.length && (step === savedStep || !calls.some((c) => changes(c.name)))) continue;
      try {
        if (this.write(log, true)) this.nameSaved();
        [saved, savedStep] = [n, step];
      } catch {
        // A full disk, or on Windows a reader of the file (an editor, a scanner): the next one does it, or save() at the end.
      }
    }
  }

  /** Start a task on the current agent. The conversation is saved as far as the returned run's events are read. */
  stream(content: Content): Run {
    this.declareDirect();
    this.fitAgent();
    const news = this.swarmMode?.notice(this.agent.log);
    if (news) this.agent.notice(news, "swarm");
    const run = this.agent.stream(this.withSkill(content));
    this.busy++;
    const over = () => void this.busy--;
    run.result.then(over, over);
    const { agent } = this;
    return { send: run.send, result: run.result, [Symbol.asyncIterator]: () => this.saving(run, agent) };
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
    if (this.worker) return content;
    const blocks = typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
    const first = blocks.find((b) => b.type === "text" && !isNotice(b)) as TextBlock | undefined;
    const m = first && /^\/skill:(\S+)\s*([\s\S]*)$/.exec(first.text.trim());
    if (!m) return content;
    const skills: readonly (Skill & { userInvocable?: boolean })[] = this.agent.skills;
    const skill = skills.find((s) => s.name === m[1]);
    if (!skill) {
      const near = closestOf(
        m[1]!,
        skills.filter((s) => s.userInvocable !== false).map((s) => s.name),
      );
      throw new Error(`no skill named ${m[1]} · ${near ? `did you mean /skill:${near}?` : "/skills lists them"}`);
    }
    if (skill.userInvocable === false) throw new Error(`the skill ${m[1]} is for the model only`);
    return [...blocks, { type: "text", text: skillText(skill, m[2]) }];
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
      return true;
    }
    if (!this.id || !log.length) return false;
    if (!this.store.save(this.id, log, this.label, this.created, midTask)) {
      let nextId = newId();
      while (!this.store.save(nextId, log, this.label, this.created, midTask)) nextId = newId();
      const was = this.id;
      this.id = nextId;
      this.notify(`session ${was} was changed by another pure; this conversation continues as session ${this.id}`);
    }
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
    this.agent = this.agent.fork(this.withoutSwarm()); // a fresh agent: the skills listing and tool follow the current set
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
    this.agent = this.agent.fork({ ...this.withoutSwarm(), log: (this.pendingReplay = log) });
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
    if (!fresh && name === this.providerName) return this.reconfigure({ model: this.providerName === "anthropic" ? resolveModel(id) : id });
    // createProvider gives undefined for anthropic: build the Agent's default here, or the fork keeps the old provider.
    const provider = createProvider(name, this.env, this.providers) ?? new AnthropicProvider({ compat: this.compat });
    this.providerName = name;
    this.reconfigure({ model: name === "anthropic" ? resolveModel(id) : id, provider });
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
      n.context = inputOf(usageOf(e.message)) + e.message.usage.output_tokens;
    }
    return { ...n, input: inputOf(spent), output: spent.outputTokens, cacheRead: spent.cacheReadTokens };
  }

  /** Keep model and effort changes in memory while the session has temporary provider settings. */
  get hasTemporaryProvider(): boolean {
    return this.sessionOnly.size > 0;
  }

  /** Refresh after setup. While any provider has session-only settings, no list goes to the disk cache: others may share its key. */
  forgetModels(name: string, save: boolean): void {
    if (save) this.sessionOnly.delete(name);
    else this.sessionOnly.add(name);
    this.catalogGeneration++;
    this.round++;
    this.catalog = null;
  }

  /**
   * The models of the current provider, and of OpenAI and the user's own providers when their keys are set, for the model picker and
   * the status line's context share. The lists from the last run come back at once when there are any (a cold
   * list call takes seconds); the providers are asked again in the background either way, once per run, and a
   * provider that fails to answer keeps its cached list. When the current provider failed to answer, or was not among
   * them (after a switch), those that failed or were not asked are asked again.
   */
  models(): Promise<ModelEntry[]> {
    if (this.catalog && this.asked.has(this.providerName) && !this.failed.has(this.providerName)) return this.catalog;
    const before = this.catalog ? this.asked : undefined; // after a setup everyone is asked again
    const round = ++this.round;
    const custom = Object.keys(this.providers ?? {}).filter((n) => hasKey(n, this.env, this.providers));
    const names = [this.providerName, ...["openai", ...custom].filter((n) => n !== this.providerName)];
    const cache = readModelCache(this.modelCache);
    const cached = names.flatMap((name) => cache[cacheKey(name, this.env, this.providers)] ?? []);
    // Each list goes into the cache as it comes. With nothing cached, the picker waits for the current provider's
    // list and then up to 3 s for the others; a slow one still lands in the cache for next time.
    const lists: ModelEntry[][] = names.map((name) => cache[cacheKey(name, this.env, this.providers)] ?? []);
    const failed = new Set<string>();
    this.asked = new Map(names.map((name) => [name, (!this.failed.has(name) && before?.get(name)) || this.ask(name)]));
    this.failed = new Set();
    const each = [...this.asked].map(async ([name, answer], i) => {
      const a = await answer;
      lists[i] = a.list;
      if (a.failed) failed.add(name);
    });
    const publish = (complete: boolean) => {
      // Setup finished meanwhile: whoever still waits gets the new lists.
      if (round !== this.round) return complete ? this.known : this.models();
      this.known = lists.flat();
      this.failed = failed;
      if (complete) this.catalog = Promise.resolve(this.known);
      return this.known;
    };
    const all = Promise.all(each).then(() => publish(true));
    const fresh = each[0].then(() => Promise.race([all, new Promise((r) => setTimeout(r, 3000).unref?.())])).then(() => publish(false));
    if (cached.length) this.known = cached;
    this.catalog = cached.length ? Promise.resolve(cached) : fresh;
    return this.catalog;
  }

  /** Ask one provider for its models, and cache them. */
  private async ask(name: string): Promise<Answer> {
    const gen = this.catalogGeneration;
    const temporary = this.hasTemporaryProvider;
    const key = cacheKey(name, this.env, this.providers);
    const cached = readModelCache(this.modelCache)[key] ?? [];
    try {
      const p = name === this.providerName ? this.agent.provider : createProvider(name, this.env, this.providers);
      const list = ((await p?.listModels?.(AbortSignal.timeout(15_000))) ?? []).map((m): ModelEntry => ({ ...m, provider: name }));
      if (!list.length || gen !== this.catalogGeneration) return { list: cached };
      // Read again: another provider's list may have come meanwhile.
      if (!temporary) writeModelCache(this.modelCache, { ...readModelCache(this.modelCache), [key]: list });
      return { list };
    } catch {
      return { list: cached, failed: true };
    }
  }

  /**
   * One provider's models. Unlike models(), it waits for that provider when the lists at hand have none of its models,
   * as after its setup, when only other providers' lists are cached. Empty when it gives no list. `from`: the lists at
   * hand, for a caller that has just got them.
   */
  async modelsOf(provider: string, from?: ModelEntry[]): Promise<ModelEntry[]> {
    const listed = (from ?? (await this.models())).filter((m) => m.provider === provider);
    const answer = this.asked.get(provider);
    if (listed.length || !answer) return listed;
    const gen = this.catalogGeneration;
    const { list } = await answer;
    // Set up again meanwhile: the answer may be another endpoint's.
    if (gen !== this.catalogGeneration) return this.modelsOf(provider);
    this.known = [...this.known.filter((m) => m.provider !== provider), ...list];
    return list;
  }

  /** The current provider for a request of another kind: what it learns there about a model does not change the agent's. */
  providerBeside(): Provider {
    return createProvider(this.providerName, this.env, this.providers) ?? this.agent.provider;
  }

  /** What the lists say about a model, the current one by default, once they are in. */
  modelInfo(provider = this.providerName, id = this.agent.model): ModelEntry | undefined {
    return this.known.find((m) => m.provider === provider && m.id === id);
  }
}

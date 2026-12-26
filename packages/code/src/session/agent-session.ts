// AgentSession: the one object every mode drives. It owns the agent and what it is made of (provider, model,
// effort) and where the conversation is kept (a saved session under ~/.pure, or a --session file), so switching
// models, resuming and saving work the same in the TUI, the plain REPL, print, JSON and RPC modes.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AnthropicProvider,
  createProvider,
  fitEffort,
  hasKey,
  resolveModel,
  splitModel,
  type CustomProviders,
  type Effort,
  type Env,
  type ModelInfo,
  type Provider,
  type ProviderName,
  noticeBlock,
} from "@pure-agent/ai";
import {
  Agent,
  coreTools,
  skillText,
  toJSONL,
  type AgentOptions,
  type AsideResult,
  type CompactionRecord,
  type Content,
  type Envelope,
  type LogEvent,
  type Run,
  type Skill,
  type Tool,
} from "@pure-agent/core";
import { replaceFile } from "../common/replace-file.js";
import { cutNotice, settled } from "./saved-log.js";
import { newId, replay, type SessionMeta, type SessionStore } from "./store.js";
import { SWARM_NOTICE, SWARM_OFF, SWARM_ON, type Swarm } from "./swarm.js";

/** What the model is told with a side question. */
export const BTW_PROMPT =
  "The user asked a side question while the main task continues. Answer it in one reply, from what this conversation already shows. Tools are off here: a tool call will not run. Don't continue the main task, and don't write tool calls or their output as text.";

/** Model lists by provider and endpoint (`cacheKey`), as the last run got them. */
type ModelCache = Record<string, ModelEntry[]>;

/** A provider's cache key: its name, and a hash of its base URL so a private host is never written down. */
function cacheKey(name: string, env: Env, providers?: CustomProviders): string {
  const base = providers?.[name]?.baseURL ?? (name === "openai" || name === "openai-compatible" ? env.OPENAI_BASE_URL : env.ANTHROPIC_BASE_URL);
  return `${name}:${createHash("sha256")
    .update(base ?? "")
    .digest("hex")
    .slice(0, 12)}`;
}

function readModelCache(file: string | undefined): ModelCache {
  if (!file) return {};
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return data && typeof data === "object" && !Array.isArray(data) ? (data as ModelCache) : {};
  } catch {
    return {};
  }
}

function writeModelCache(file: string | undefined, cache: ModelCache): void {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(cache));
  } catch {
    // A cache that can't be written only costs the next /model a wait.
  }
}

/** A model a picker can offer, with the provider that lists it. */
export type ModelEntry = ModelInfo & { provider: string };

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
  /** Makes the swarm for /swarm and --swarm, its workers' logs in `dir`, and the tools the lead gets for it. */
  swarm?: (dir: string) => { swarm: Swarm; tools: Tool[] };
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
  /** The swarm while swarm mode is on; it lasts until the conversation ends. */
  swarm?: Swarm;
  private readonly makeSwarm?: AgentSessionOptions["swarm"];
  /** The folder of a swarm whose conversation is not saved: removed with the conversation. */
  private swarmTemp?: string;
  private readonly worker: boolean;
  private readonly base: AgentSessionOptions["agent"];
  private readonly env: Env;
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
  private asked = new Map<string, Promise<ModelEntry[]>>();
  /** The providers that failed to answer it. */
  private failed = new Set<string>();
  /** The effort the agent was made with. */
  private sentEffort: Effort;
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
    this.makeSwarm = o.swarm;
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
    await this.swarm?.close();
    if (this.swarmTemp) fs.rmSync(this.swarmTemp, { recursive: true, force: true, maxRetries: 3 });
    this.swarmTemp = undefined;
    const before = this.agent.log.length;
    await this.agent.end(reason);
    return this.agent.log.length > before;
  }

  /**
   * Before the first task (or the rpc `ready` line): add the direct tools to this agent and to every agent the
   * session makes later. Once; later calls do nothing.
   */
  declareDirect(): void {
    const take = this.direct;
    if (!take) return;
    this.direct = undefined;
    const tools = take();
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
    if (!this.makeSwarm) throw new Error("this session has no swarm mode");
    this.declareDirect(); // or it would put the plain tools back later
    const dir = this.file
      ? `${path.resolve(this.file)}.swarm`
      : this.id
        ? path.join(this.store.dir, `${this.id}.swarm`)
        : (this.swarmTemp = fs.mkdtempSync(path.join(os.tmpdir(), "pure-swarm-")));
    const { swarm, tools } = this.makeSwarm(dir);
    const own = (this.base.tools ?? coreTools).filter((t) => !tools.some((x) => x.name === t.name));
    this.agent = this.agent.continueWith({ tools: [...own, ...tools], background: swarm });
    this.agent.notice(SWARM_NOTICE, "swarm");
    return (this.swarm = swarm);
  }

  /** What the next conversation's agent is made with: without the swarm, when there was one. */
  private withoutSwarm(): Partial<AgentOptions> {
    if (!this.swarm) return {};
    this.swarm = undefined;
    return { tools: this.base.tools ?? coreTools };
  }

  /** Whether the model still believes in a swarm: the conversation had one, and nothing has said it is off. */
  private hadSwarm(): boolean {
    let had = false;
    for (const e of this.agent.log)
      if (e.type === "notice" && e.source === "swarm") had = e.content.startsWith(SWARM_ON) || (had && e.content !== SWARM_OFF);
    return had;
  }

  /**
   * A run's events, with the conversation saved after its prompt and after each step, so that little is lost if the
   * process is killed. Only while every call has its result, as a saved conversation must.
   */
  private async *saving(run: Run, agent: Agent): AsyncGenerator<Envelope> {
    const due = (e: { type: string }) => e.type === "user" || e.type === "tool_result";
    let saved = 0;
    for await (const env of run) {
      yield env;
      if (env.agent !== agent.name || !due(env.event) || agent !== this.agent) continue;
      const { log } = agent;
      // The log may be ahead of the events: calls answered together are all in it by the first one's event, and saved once.
      const n = log.filter(due).length;
      if (n === saved || settled(log) < log.length) continue;
      try {
        if (this.write(log, true)) this.nameSaved();
        saved = n;
      } catch {
        // A full disk, or on Windows a reader of the file (an editor, a scanner): the next one does it, or save() at the end.
      }
    }
  }

  /** Start a task on the current agent. The conversation is saved as far as the returned run's events are read. */
  stream(content: Content): Run {
    this.declareDirect();
    this.fitAgent();
    if (!this.swarm && this.hadSwarm()) this.agent.notice(SWARM_OFF, "swarm");
    const run = this.agent.stream(this.worker ? content : this.invokeSkill(content));
    const { agent } = this;
    return { send: run.send, result: run.result, [Symbol.asyncIterator]: () => this.saving(run, agent) };
  }

  /**
   * /compact: summarize the conversation so far and go on from the summary, the user's messages and its recent
   * part; saved at once. `focus` says what the summary should keep. Throws with a message for the user.
   */
  /** Side questions asked with /btw in this process: how many and their tokens. Not saved. */
  readonly asides = { count: 0, input: 0, output: 0, cacheRead: 0 };
  /** The last side question and its answer, for a bare /btw. */
  lastAside?: { question: string; answer: AsideResult };

  /**
   * A side question (/btw): answered from the conversation so far on the warm cache, with no tools; never saved.
   * May be asked while a task runs.
   */
  async aside(question: string, opts: { signal?: AbortSignal; onText?: (text: string) => void } = {}): Promise<AsideResult> {
    const r = await this.agent.aside([noticeBlock(BTW_PROMPT, "btw"), { type: "text", text: question }], opts);
    const u = r.usage;
    this.asides.count++;
    this.asides.input += u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
    this.asides.output += u.outputTokens;
    this.asides.cacheRead += u.cacheReadTokens;
    this.lastAside = { question, answer: r };
    return r;
  }

  async compact(focus?: string): Promise<CompactionRecord> {
    if (!this.agent.log.some((e) => e.type === "model_response")) throw new Error("nothing to compact yet");
    this.fitAgent();
    const rec = await this.agent.compact(focus?.trim() ? { instructions: focus.trim() } : {});
    this.save();
    return rec;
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

  /** "/skill:name args" as the first text: the skill's instructions go with it. Throws for an unknown skill. */
  private invokeSkill(content: Content): Content {
    const blocks = typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
    const first = blocks.find((b) => b.type === "text");
    const m = first && /^\/skill:(\S+)\s*([\s\S]*)$/.exec(first.text.trim());
    if (!m) return content;
    const skill = this.agent.skills.find((s) => s.name === m[1]) as (Skill & { userInvocable?: boolean }) | undefined;
    if (!skill) throw new Error(`no skill named ${m[1]} · /skills lists them`);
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
    const n = { tasks: 0, turns: 0, input: 0, output: 0, cacheRead: 0, context: 0 };
    for (const e of this.agent.log) {
      if (e.type === "done") n.tasks++;
      if (e.type !== "model_response") continue;
      const u = e.message.usage;
      const read = u.cache_read_input_tokens ?? 0;
      const input = u.input_tokens + read + (u.cache_creation_input_tokens ?? 0);
      n.turns++;
      n.input += input;
      n.output += u.output_tokens;
      n.cacheRead += read;
      n.context = input + u.output_tokens;
    }
    return n;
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
    this.catalog = null;
  }

  /**
   * The models of the current provider, and of OpenAI and the user's own providers when their keys are set, for the model picker and
   * the status line's context share. The lists from the last run come back at once when there are any (a cold
   * list call takes seconds); the providers are asked again in the background either way, once per run, and a
   * provider that fails to answer keeps its cached list. All are asked again when the current provider failed to
   * answer, or was not among them (after a switch).
   */
  models(): Promise<ModelEntry[]> {
    if (this.catalog && this.asked.has(this.providerName) && !this.failed.has(this.providerName)) return this.catalog;
    if (this.catalog) this.catalogGeneration++; // an answer still on its way is for the lists before
    const gen = this.catalogGeneration;
    const temporary = this.hasTemporaryProvider;
    const custom = Object.keys(this.providers ?? {}).filter((n) => hasKey(n, this.env, this.providers));
    const names = [this.providerName, ...["openai", ...custom].filter((n) => n !== this.providerName)];
    const cache = readModelCache(this.modelCache);
    const cached = names.flatMap((name) => cache[cacheKey(name, this.env, this.providers)] ?? []);
    // Each list goes into the cache as it comes. With nothing cached, the picker waits for the current provider's
    // list and then up to 3 s for the others; a slow one still lands in the cache for next time.
    const lists: ModelEntry[][] = names.map((name) => cache[cacheKey(name, this.env, this.providers)] ?? []);
    const failed = new Set<string>();
    this.failed = new Set();
    const each = names.map(async (name, i) => {
      const key = cacheKey(name, this.env, this.providers);
      try {
        const p = name === this.providerName ? this.agent.provider : createProvider(name, this.env, this.providers);
        const list = ((await p?.listModels?.(AbortSignal.timeout(15_000))) ?? []).map((m): ModelEntry => ({ ...m, provider: name }));
        if (!list.length || gen !== this.catalogGeneration) return;
        lists[i] = list;
        if (temporary) return;
        cache[key] = list;
        writeModelCache(this.modelCache, cache);
      } catch {
        failed.add(name); // its cached list (if any) stays
      }
    });
    this.asked = new Map(names.map((name, i) => [name, each[i]!.then(() => lists[i]!)]));
    const publish = (complete: boolean) => {
      // Setup finished meanwhile: whoever still waits gets the new lists.
      if (gen !== this.catalogGeneration) return complete ? this.known : this.models();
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
    const list = await answer;
    // Set up again meanwhile: the answer may be another endpoint's.
    if (gen !== this.catalogGeneration) return this.modelsOf(provider);
    this.known = [...this.known.filter((m) => m.provider !== provider), ...list];
    return list;
  }

  /** What the lists say about the current model, once they are in. */
  modelInfo(): ModelEntry | undefined {
    return this.known.find((m) => m.provider === this.providerName && m.id === this.agent.model);
  }
}

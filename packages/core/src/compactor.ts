// Runs a compaction: asks the model for the summary, checks it and starts the new epoch; and decides when one is due
// before a request. The parts that need no model are in compaction.ts.
import { estimateMessages, estimateTokens, isContextOverflow, type ContextOverflowError, type ModelRequest, type Provider } from "@pure-agent/ai";
import {
  checkSummary,
  cutPoint,
  epochContent,
  FALLBACK_SYSTEM,
  keepFor,
  lastEpoch,
  outputCap,
  quotePrompts,
  reserveFor,
  skillBodies,
  summaryPrompt,
  transcript,
  type CompactionOptions,
  type CompactionRecord,
  type CompactionTrigger,
} from "./compaction.js";
import type { ContextMeter, Conversation } from "./context-meter.js";
import type { HookInput, HookOutcome } from "./hooks.js";
import type { InstructionLoader } from "./instructions.js";
import { fold } from "./log.js";
import type { AgentEvent, LogEvent, Message, Usage, UsageOrigin } from "./types.js";

/** What a compactor uses of its agent. */
export interface CompactorHost {
  readonly conversation: Conversation;
  readonly meter: ContextMeter;
  readonly provider: Provider;
  /** The compaction settings now; undefined when compaction is off. */
  settings(): CompactionOptions | undefined;
  /** The agent's output cap now. */
  maxTokens(): number;
  /** A request as the agent's next turn would send it, with these messages. */
  request(messages: Message[]): ModelRequest;
  /** The skills listing a new epoch opens with. */
  skills(): string;
  /** The system prompt of an epoch with this skills listing, for its size (without `appendSystem`). */
  epochSystem(skills: string): string;
}

/** An agent's instruction files: read them again, or, when that fails, take them as last read. */
export interface InstructionSource {
  load(): ReturnType<InstructionLoader>;
  current(): Awaited<ReturnType<InstructionLoader>>;
}

/** The run (or the compact() call) a compaction belongs to. */
export interface CompactionRun {
  readonly signal: AbortSignal;
  /** A sub-agent's: no session hooks. */
  readonly nested: boolean;
  /** Automatic compaction is off for the rest of the run. auto() sets it when the conversation refills too fast. */
  paused: boolean;
  emit(event: AgentEvent): void;
  /** Add an event to the log and to the conversation. */
  record(event: LogEvent): void;
  /** Run the hooks for an event. The caller records the outcome. */
  fire(input: Omit<HookInput, "agent" | "cwd">, id: string): Promise<HookOutcome>;
  /** Right after a new epoch is logged: drop the news it opens with. Returns the instruction files to read again, if any. */
  openEpoch(): InstructionSource | undefined;
  /** At the end of a compaction, after everything a replay takes as part of it: log what goes on beside the run. */
  remind(): void;
}

/** Compacts one agent's conversation, and remembers how its automatic compactions went. */
export class Compactor {
  /** Automatic compactions that failed in a row; at 3 they stop until a manual or overflow one succeeds. */
  private autoFailures = 0;
  /** Model turns at the last automatic compaction, and how many in a row came within 3 turns of the one before. */
  private lastAuto?: number;
  private rapidAutos = 0;

  constructor(private readonly host: CompactorHost) {}

  /** Clear automatic compaction history when the conversation is cleared. */
  reset(): void {
    this.autoFailures = 0;
    this.lastAuto = undefined;
    this.rapidAutos = 0;
  }

  /**
   * Before a request: compact when the conversation is past the threshold. Fails open (the request goes as it
   * is); three failures in a row stop it until a manual or overflow compaction succeeds, and three compactions
   * within three model turns of each other stop it for the run. True when the run was interrupted meanwhile.
   */
  async auto(run: CompactionRun, add: (u: Usage) => void): Promise<boolean> {
    const { meter } = this.host;
    const settings = this.host.settings();
    if (!settings || settings.auto === false || run.paused || this.autoFailures >= 3) return false;
    const { log } = this.host.conversation;
    // Not twice without a response in between: the new epoch has not been measured yet.
    const epoch = lastEpoch(log);
    if (epoch >= 0 && !log.slice(epoch + 1).some((e) => e.type === "model_response")) return false;
    const usage = meter.usage();
    if (usage.threshold === undefined || usage.tokens <= usage.threshold) return false;
    const out = await this.compact("auto", run, { landing: Math.floor(0.8 * usage.threshold) });
    if (typeof out !== "string" && out.usage) add(out.usage);
    if (run.signal.aborted) return true;
    if (typeof out === "string" || !out.ok) {
      if (++this.autoFailures === 3) run.emit({ type: "compaction_paused", reason: "breaker" });
      return false;
    }
    const turns = log.filter((e) => e.type === "model_response").length;
    this.rapidAutos = this.lastAuto !== undefined && turns - this.lastAuto < 3 ? this.rapidAutos + 1 : 0;
    this.lastAuto = turns;
    if (this.rapidAutos >= 3) {
      this.rapidAutos = 0;
      run.paused = true;
      run.emit({ type: "compaction_paused", reason: "refill" });
    }
    return false;
  }

  /**
   * Summarize the conversation before a cut point and start a new epoch (see compaction.ts): the summary request
   * first shares the last request's prefix, so its cache holds; if that fails, a text-only fallback with long
   * outputs clipped and the oldest exchanges dropped. Returns the logged record, or a PreCompact hook's refusal.
   */
  async compact(
    trigger: CompactionTrigger,
    run: CompactionRun,
    opts: { focus?: string; overflow?: ContextOverflowError; landing?: number } = {},
  ): Promise<CompactionRecord | string> {
    const { meter, conversation } = this.host;
    const settings = this.host.settings();
    const { log } = conversation;
    const prev = lastEpoch(log);
    const prevRec = log[prev];
    const earlier = prevRec?.type === "compaction" && prevRec.ok ? prevRec : undefined;
    const tokensBefore = meter.estimate(conversation.system(), conversation.messages);
    // Unknown window: what the API reported, or a little less than what it refused.
    const overflow = opts.overflow;
    const window = meter.window() ?? overflow?.limit ?? (overflow ? Math.floor(0.85 * (overflow.tokens ?? tokensBefore)) : undefined);
    const keep = settings?.keepTokens ?? keepFor(window);
    const usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    let origin: UsageOrigin = {};
    const fail = (error: string): CompactionRecord => {
      const rec: CompactionRecord = {
        type: "compaction",
        trigger,
        ok: false,
        error,
        tokensBefore,
        ...(usage.inputTokens ? { usage } : {}),
        ...origin,
      };
      run.record(rec);
      return rec;
    };
    const cut = cutPoint(log, prev + 1, earlier?.firstKept ?? 0, keep);
    if (cut === undefined) return fail("there is nothing earlier to summarize");
    run.emit({ type: "compaction_start", trigger, tokens: tokensBefore });

    const id = `compact:${log.length}`;
    const hookTrigger = trigger === "manual" ? "manual" : "auto";
    const pre = await run.fire({ event: "PreCompact", trigger: hookTrigger, ...(opts.focus ? { customInstructions: opts.focus } : {}) }, id);
    for (const r of pre.records) run.record(r);
    if (pre.block) return pre.block;
    if (run.signal.aborted) return fail("interrupted");
    const hook = pre.records.flatMap((r) => (r.context ? [r.context] : [])).join("\n\n");
    const instruction = summaryPrompt({ update: earlier !== undefined, focus: opts.focus, hook, custom: settings?.prompt });

    // A summary that fails its checks, or a request that does not fit, may work as the fallback; other API errors won't.
    const ask = async (req: ModelRequest): Promise<{ text: string } | { error: string; retry: boolean }> => {
      try {
        const m = await this.host.provider.sample(req, { signal: run.signal, emit: () => {} });
        origin = { provider: this.host.provider.name, model: m.model, time: Date.now() };
        usage.inputTokens += m.usage.input_tokens;
        usage.outputTokens += m.usage.output_tokens;
        usage.cacheReadTokens += m.usage.cache_read_input_tokens ?? 0;
        usage.cacheWriteTokens += m.usage.cache_creation_input_tokens ?? 0;
        const checked = checkSummary(m, settings?.prompt === undefined);
        return checked.ok ? { text: checked.text } : { error: checked.error, retry: true };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err), retry: isContextOverflow(err) };
      }
    };

    // Level 1: the conversation before the cut, as last sent, then the instruction as a message of its own. Not a
    // notice in the last message: that one may hold a question the model would answer instead.
    const before = fold(log.slice(0, cut));
    before.push({ role: "user", content: [{ type: "text", text: instruction }] });
    let summary = await ask(this.host.request(before));
    let fallback = false;
    if ("error" in summary && summary.retry && !run.signal.aborted) {
      // Level 2: no tools, the conversation as text, long outputs clipped, the oldest exchanges dropped to fit.
      fallback = true;
      const budget = window ? window - reserveFor(window) : Number.POSITIVE_INFINITY;
      const text = transcript(log, earlier?.firstKept ?? 0, cut, earlier?.content ?? [], budget - estimateTokens(instruction) - 1_000);
      const fallbackMessages: Message[] = [{ role: "user", content: `${text}\n\n${instruction}` }];
      const cap = Math.min(this.host.maxTokens(), 32_000);
      summary = await ask({
        ...this.host.request(fallbackMessages),
        system: FALLBACK_SYSTEM,
        tools: [],
        maxTokens: window ? outputCap(cap, window, estimateTokens(FALLBACK_SYSTEM) + estimateMessages(fallbackMessages)) : cap,
      });
    }
    if (run.signal.aborted) return fail("interrupted");
    if ("error" in summary) return fail(summary.error);

    const skills = this.host.skills();
    const rec: CompactionRecord = {
      type: "compaction",
      trigger,
      ok: true,
      firstKept: cut,
      content: epochContent(summary.text, quotePrompts(log, cut, keep), skillBodies(log, cut)),
      skills,
      tokensBefore,
      tokensAfter: 0,
      usage,
      ...origin,
      ...(opts.focus?.trim() ? { instructions: opts.focus.trim() } : {}),
      ...(fallback ? { fallback: true as const } : {}),
    };
    rec.tokensAfter = meter.estimate(this.host.epochSystem(skills), fold([...log, rec]));
    if (rec.tokensAfter >= tokensBefore)
      return fail(`the summary did not make the conversation smaller (${rec.tokensAfter} of ${tokensBefore} tokens)`);
    // An automatic compaction must land well below the threshold, or the next request would compact again.
    if (opts.landing !== undefined && rec.tokensAfter > opts.landing)
      return fail(`the conversation stayed too large (${rec.tokensAfter} tokens; at most ${opts.landing} would last)`);

    run.record(rec);
    this.autoFailures = 0;
    // Awaited only when there are files to read: the hooks below start in the same tick as the new epoch otherwise.
    const source = run.openEpoch();
    if (source) {
      let now: ReturnType<InstructionSource["current"]>;
      try {
        now = await source.load();
      } catch {
        now = source.current();
      }
      run.record({ type: "instructions", reason: "compact", files: now.files, skipped: now.skipped });
    }
    if (!run.nested) {
      const start = await run.fire({ event: "SessionStart", source: "compact" }, id);
      for (const r of start.records) run.record(r);
    }
    const post = await run.fire({ event: "PostCompact", trigger: hookTrigger, summary: summary.text }, id);
    for (const r of post.records) run.record(r);
    run.remind();
    return rec;
  }
}

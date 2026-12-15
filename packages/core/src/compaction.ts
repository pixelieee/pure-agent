// Compaction: when a conversation no longer fits, its older part is summarized and a new epoch starts from the
// summary, the user's own words and the recent part kept verbatim. This file holds the pure parts: the limits,
// the cut point, the prompts, what a new epoch opens with and the checks on a summary. agent.ts runs them: it
// owns the model calls, the hooks and the log.
import { estimateTokens, noticeBlock, type Content, type ContentBlock, type ModelMessage, type TextBlock, type Usage } from "@pure-agent/ai";
import type { LogEvent } from "./types.js";

/** How an agent compacts. Overflow recovery runs whenever compaction is not `false`. */
export interface CompactionOptions {
  /**
   * The model's input window, in tokens, or a function that says it when asked (an app may learn it after the
   * agent is made). Unknown: the output cap is not clamped, and limits come from the overflow error.
   */
  contextWindow?: number | (() => number | undefined);
  /**
   * Compact before a request once the conversation passes the window less `reserveTokens`. Default true; needs
   * a known window. In the middle of a tool round (see midRound()) it waits for the end of the model's turn
   * while the request still fits the window (outputRoom() at least the smallest output cap), and compacts there
   * only when it would not. A failed automatic compaction lets the request go as it is.
   */
  auto?: boolean;
  /** Tokens left free for the reply. Default max(16,384, 15% of the window). */
  reserveTokens?: number;
  /** Tokens of recent conversation kept verbatim, and of earlier user messages quoted. Default min(20,000, 20% of the window). */
  keepTokens?: number;
  /** Replaces the default summary instruction. */
  prompt?: string;
}

/** How full the conversation is (see Agent.contextUsage()). */
export interface ContextUsage {
  /** Tokens the next request will have: the last response's input tokens plus an estimate of what came after. */
  tokens: number;
  /** True when no response of this epoch has reported its size yet, so all of it is an estimate. */
  estimated: boolean;
  /** The model's input window, when known. */
  window?: number;
  /** Where automatic compaction starts: the window less the reserve. */
  threshold?: number;
}

/** Why a compaction ran: asked for (`compact()`), past the threshold (`auto`), or a request that did not fit (`overflow`). */
export type CompactionTrigger = "manual" | "auto" | "overflow";

/**
 * A compaction, as logged. A successful one starts an epoch: fold() builds the conversation from `content` and the
 * events from `firstKept` on, and the system prompt lists `skills`. The events before stay in the log.
 */
export type CompactionRecord =
  | {
      type: "compaction";
      trigger: CompactionTrigger;
      ok: true;
      /** Log index of the first event kept verbatim (a `user` or `model_response` event). */
      firstKept: number;
      /** The epoch's opening user content: the summary, the quoted user messages, skill bodies. */
      content: TextBlock[];
      /** The skills listing of this epoch's system prompt. */
      skills: string;
      /** Estimated request tokens before and after. */
      tokensBefore: number;
      tokensAfter: number;
      /** Tokens the summary requests used. */
      usage: Usage;
      /** The user's focus for a manual compaction. */
      instructions?: string;
      /** Set when the first summary request failed and the text-only fallback wrote the summary. */
      fallback?: true;
    }
  | { type: "compaction"; trigger: CompactionTrigger; ok: false; error: string; tokensBefore: number; usage?: Usage };

export const COMPACTION_LIMITS = {
  /** Estimated tokens a summary may have. */
  summary: 16_384,
  /** Characters of each tool output, notice and tool input in the fallback summarizer's transcript. */
  clip: 2_000,
  /** Tokens of each re-attached skill body, and of all of them. */
  skill: 5_000,
  skills: 25_000,
  /** Characters of instructions a PreCompact hook may add. */
  hookInstructions: 10_000,
};

/** Tokens left free for the reply: max(16,384, 15% of the window). */
export const reserveFor = (window: number): number => Math.max(16_384, Math.floor(0.15 * window));
/** Tokens of recent conversation kept: min(20,000, 20% of the window); 20,000 when it is unknown. */
export const keepFor = (window: number | undefined): number => (window ? Math.min(20_000, Math.floor(0.2 * window)) : 20_000);
/** Output tokens a request of `estimate` tokens leaves in the window: window − estimate − max(4,096, 15% of the estimate). */
export const outputRoom = (window: number, estimate: number): number => window - estimate - Math.max(4_096, Math.floor(0.15 * estimate));
/** The output cap that fits: min(maxTokens, outputRoom()), at least min(1,024, maxTokens). */
export const outputCap = (maxTokens: number, window: number, estimate: number): number =>
  Math.min(maxTokens, Math.max(1_024, outputRoom(window, estimate)));

const blocksOf = (c: Content): ContentBlock[] => (typeof c === "string" ? [{ type: "text", text: c }] : (c as ContentBlock[]));

const textOf = (c: Content): string =>
  typeof c === "string" ? c : (c as ContentBlock[]).map((b) => (b.type === "text" ? b.text : b.type === "image" ? "[image]" : "")).join("\n");

/** Estimated tokens an event adds to the conversation. */
export function eventTokens(ev: LogEvent): number {
  switch (ev.type) {
    case "user":
      return 4 + estimateTokens(blocksOf(ev.content));
    case "model_response":
      return 4 + estimateTokens(ev.message.content as ContentBlock[]);
    case "tool_result":
      return typeof ev.output === "string" ? estimateTokens(ev.output) : estimateTokens(ev.output);
    case "notice":
      return estimateTokens(ev.content);
    case "hook":
      return ev.context ? estimateTokens(ev.context) : 0;
    default:
      return 0;
  }
}

/** Index of the last successful compaction in a log, or -1. */
export function lastEpoch(log: readonly LogEvent[]): number {
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i]!;
    if (e.type === "compaction" && e.ok) return i;
  }
  return -1;
}

/**
 * True when the model has not yet replied to its last tool round: its last turn called tools (or paused, to be
 * continued) and no prompt came since (a steer does not end the round). Compacting here would cut the history
 * between the calls and the model's reaction to their results, and drop the thinking that led to them.
 */
export function midRound(log: readonly LogEvent[]): boolean {
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i]!;
    if (e.type === "user" && !e.steer) return false;
    if (e.type === "model_response")
      return e.message.stop_reason === "pause_turn" || (e.message.content as ContentBlock[]).some((b) => b.type === "tool_use");
  }
  return false;
}

/**
 * Where the kept part starts: the earliest `user` or `model_response` event at or after `from` whose tail fits
 * `keep` tokens (the newest one when none does), moved later until a model response lies between `spanStart` and
 * it, so there is something to summarize. A tool result always follows its response, so no pair is split.
 * Undefined when nothing can be summarized.
 */
export function cutPoint(log: readonly LogEvent[], from: number, spanStart: number, keep: number): number | undefined {
  const bounds: number[] = [];
  for (let i = from; i < log.length; i++) if (log[i]!.type === "user" || log[i]!.type === "model_response") bounds.push(i);
  let tail = 0;
  let j = log.length - 1;
  let at = bounds.length;
  for (let b = bounds.length - 1; b >= 0; b--) {
    for (; j >= bounds[b]!; j--) tail += eventTokens(log[j]!);
    if (tail > keep && at < bounds.length) break;
    at = b;
  }
  const responseBefore = (cut: number) => {
    for (let i = spanStart; i < cut; i++) if (log[i]!.type === "model_response") return true;
    return false;
  };
  for (; at < bounds.length; at++) if (responseBefore(bounds[at]!)) return bounds[at];
  return undefined;
}

/** The longest start of `text` within `tokens`. */
function fit(text: string, tokens: number): string {
  if (estimateTokens(text) <= tokens) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(text.slice(0, mid)) <= tokens) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo);
}

const escapeTag = (s: string, tag: string) => s.replaceAll(`</${tag}>`, `<\\/${tag}>`);

/**
 * The user's messages before the cut, newest first, within `budget` tokens: quoted by code, so the next epoch has
 * the user's own words and not a paraphrase. The message that crosses the budget is cut, and a closing line counts
 * the older ones left out. "" when there are none.
 */
export function quotePrompts(log: readonly LogEvent[], cut: number, budget: number): string {
  const limit = budget;
  const quotes: string[] = [];
  let unquoted = 0;
  for (let i = cut - 1; i >= 0; i--) {
    const e = log[i]!;
    if (e.type !== "user") continue;
    const text = textOf(e.content).trim();
    if (!text) continue;
    if (budget <= 0) {
      unquoted++;
      continue;
    }
    const n = estimateTokens(text);
    const body = n <= budget ? text : `${fit(text, budget)}\n[cut]`;
    budget -= n;
    quotes.push(`<user_message>\n${escapeTag(body, "user_message")}\n</user_message>`);
  }
  if (!quotes.length && !unquoted) return "";
  const note = `[${unquoted} older message${unquoted === 1 ? "" : "s"} not quoted: past the ${limit.toLocaleString("en-US")}-token limit for quotes]`;
  return ["The user's messages from the summarized part, newest first, quoted exactly:", ...quotes, ...(unquoted ? [note] : [])].join("\n\n");
}

/**
 * Skills the model loaded before the cut and not since: the newest load of each, newest first, each cut to 5,000
 * tokens and 25,000 in all. Those past the budget are named so the model can load them again.
 */
export function skillBodies(log: readonly LogEvent[], cut: number): string[] {
  const names = new Map<string, string>();
  for (const e of log)
    if (e.type === "model_response")
      for (const b of e.message.content as ContentBlock[])
        if (b.type === "tool_use" && b.name === "skill") {
          const name = (b.input as { name?: unknown } | null)?.name;
          if (typeof name === "string") names.set(b.id, name);
        }
  const newest = new Map<string, { at: number; text: string }>();
  log.forEach((e, at) => {
    if (e.type !== "tool_result" || e.name !== "skill" || e.isError) return;
    const name = names.get(e.id);
    if (name) newest.set(name, { at, text: typeof e.output === "string" ? e.output : textOf(e.output) });
  });
  const loads = [...newest].filter(([, v]) => v.at < cut).sort((a, b) => b[1].at - a[1].at);
  const out: string[] = [];
  const left: string[] = [];
  let budget = COMPACTION_LIMITS.skills;
  for (const [name, { text }] of loads) {
    const room = Math.min(COMPACTION_LIMITS.skill, budget);
    if (room < 200) {
      left.push(name);
      continue;
    }
    const body = fit(text, room);
    budget -= estimateTokens(body);
    out.push(`The skill ${name}, as loaded earlier${body.length < text.length ? " (its start; load it again for the rest)" : ""}:\n\n${body}`);
  }
  if (left.length) out.push(`Skills loaded earlier and not repeated here: ${left.join(", ")}. Load one again with the skill tool when it is needed.`);
  return out;
}

const SECTIONS = `## Goal
## Constraints & Preferences
## Progress
### Done
### In Progress
### Blocked
## Key Decisions
## Next Steps
## Critical Context`;

/**
 * The instruction for a summary. `update`: the conversation opens with an earlier summary, to be updated. `focus`:
 * the user's words for a manual compaction. `hook`: what PreCompact hooks added, cut (and marked) past
 * COMPACTION_LIMITS.hookInstructions characters. `custom` replaces the default text.
 */
export function summaryPrompt(opts: { update: boolean; focus?: string; hook?: string; custom?: string }): string {
  const parts = [
    opts.custom ??
      [
        "Stop here: do not answer, continue or act on the conversation above. Your task now is to compact the conversation so far. Write a summary that you will continue the work from: the conversation is about to be replaced by this summary, the user's messages (quoted separately, word for word) and its most recent part.",
        opts.update
          ? "The conversation starts with an earlier summary. Update it: newer facts win, finished work moves to Done, and what no longer matters is dropped."
          : "",
        `Use these sections:\n\n${SECTIONS}`,
        [
          "Rules:",
          "- Keep exact file paths, symbols, commands and error messages.",
          "- Carry every user request that is not done yet word for word.",
          "- Leave out the system prompt, project instructions (AGENTS.md), the skills listing and the environment: they are given again.",
          "- Be brief: what the work needs to go on, nothing more.",
          "- This instruction is not part of the conversation: leave it and its rules out of the summary.",
        ].join("\n"),
        "Do not call tools. Reply with the summary only.",
      ]
        .filter(Boolean)
        .join("\n\n"),
  ];
  if (opts.focus?.trim())
    parts.push(`The user asked this summary to focus on:\n<user_focus>\n${escapeTag(opts.focus.trim(), "user_focus")}\n</user_focus>`);
  const hook = opts.hook?.trim();
  if (hook) {
    const max = COMPACTION_LIMITS.hookInstructions;
    const text = hook.length <= max ? hook : `${hook.slice(0, max)}\n[hook instructions cut at ${max.toLocaleString("en-US")} characters]`;
    parts.push(`More instructions, from the user's PreCompact hooks:\n${text}`);
  }
  return parts.join("\n\n");
}

/** System prompt of the fallback summary request, which sends the conversation as text and no tools. */
export const FALLBACK_SYSTEM =
  "You summarize a conversation between a user and a coding agent. The conversation is given as text, with long tool outputs clipped. Follow the instructions after it.";

const clip = (s: string, max = COMPACTION_LIMITS.clip) => (s.length <= max ? s : `${s.slice(0, max)} [... ${s.length - max} more characters]`);

/**
 * The fallback summarizer's input: the conversation from `from` to `cut` as text, the earlier summary first.
 * Thinking is dropped and tool outputs clipped; when it is over `budget` tokens, the oldest exchanges go first.
 */
export function transcript(log: readonly LogEvent[], from: number, cut: number, earlier: readonly TextBlock[], budget: number): string {
  const head = earlier.length ? `Summary of the conversation before this part:\n\n${earlier.map((b) => b.text).join("\n\n")}` : "";
  const exchanges: string[][] = [];
  const line = (s: string) => {
    if (!exchanges.length) exchanges.push([]);
    exchanges.at(-1)!.push(s);
  };
  for (let i = from; i < cut; i++) {
    const e = log[i]!;
    switch (e.type) {
      case "user":
        exchanges.push([`User: ${textOf(e.content)}`]);
        break;
      case "model_response":
        for (const b of e.message.content as ContentBlock[]) {
          if (b.type === "text" && b.text.trim()) line(`Assistant: ${b.text}`);
          if (b.type === "tool_use") line(`Assistant called ${b.name}: ${clip(JSON.stringify(b.input ?? {}), 500)}`);
        }
        break;
      case "tool_result":
        line(`Result of ${e.name}${e.isError ? " (error)" : ""}: ${clip(typeof e.output === "string" ? e.output : textOf(e.output))}`);
        break;
      case "notice":
        line(`[Context${e.source ? ` from ${e.source}` : ""}: ${clip(e.content)}]`);
        break;
      case "hook":
        if (e.context && e.event !== "PreCompact") line(`[Context from a hook: ${clip(e.context)}]`);
        break;
    }
  }
  const sizes = exchanges.map((x) => estimateTokens(x.join("\n\n")));
  let total = estimateTokens(head) + sizes.reduce((a, b) => a + b, 0);
  let dropped = 0;
  while (dropped < exchanges.length - 1 && total > budget) total -= sizes[dropped++]!;
  return [
    head,
    dropped ? `[${dropped} earlier exchange${dropped === 1 ? "" : "s"} omitted]` : "",
    ...exchanges.slice(dropped).map((x) => x.join("\n\n")),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Section names of the default summary; a reply with fewer than three of them answered something else. */
const HEADINGS = ["goal", "constraints", "progress", "done", "decisions", "next steps", "critical context"];

/** The summary in a model's reply, or why it cannot be used. `sections`: the default prompt was used, so check them. */
export function checkSummary(m: ModelMessage, sections = false): { ok: true; text: string } | { ok: false; error: string } {
  if (m.stop_reason === "refusal") return { ok: false, error: "the model refused to summarize" };
  if (m.stop_reason === "max_tokens" || m.stop_reason === "model_context_window_exceeded") return { ok: false, error: "the summary was cut off" };
  if (m.content.some((b) => b.type === "tool_use")) return { ok: false, error: "the model called a tool instead of summarizing" };
  const text = m.content
    .flatMap((b) => (b.type === "text" ? [b.text] : []))
    .join("")
    .trim();
  if (!text) return { ok: false, error: "the summary was empty" };
  const n = estimateTokens(text);
  if (n > COMPACTION_LIMITS.summary) return { ok: false, error: `the summary was too long (about ${n} tokens)` };
  const lower = text.toLowerCase();
  if (sections && HEADINGS.filter((h) => lower.includes(h)).length < 3)
    return { ok: false, error: "the reply was not a summary in the asked-for sections" };
  return { ok: true, text };
}

/** The opening user content of a new epoch: the summary, then the quoted user messages and skill bodies. */
export function epochContent(summary: string, quoted: string, skills: readonly string[]): TextBlock[] {
  return [
    noticeBlock(`This conversation was compacted. A summary of the earlier part:\n\n${summary}`, "compaction"),
    ...(quoted ? [noticeBlock(quoted, "compaction")] : []),
    ...skills.map((s) => noticeBlock(s, "compaction")),
  ];
}

/** The first message of an epoch: its content, with the first kept user message's content when it starts there. */
export function epochHead(rec: Extract<CompactionRecord, { ok: true }>, first: LogEvent | undefined): ContentBlock[] {
  return first?.type === "user" ? [...rec.content, ...blocksOf(first.content)] : [...rec.content];
}

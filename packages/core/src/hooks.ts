// Lifecycle hooks: code that runs at fixed points of a run and may refuse, rewrite, ask or add context.
// Hooks only ever tighten: none can approve a call. The dispatcher here is pure; loop.ts (tool-runner.ts for a
// call, compactor.ts for a compaction) decides where each event fires and records the effects in the log, so a replay applies them
// without running anything.
import { startOf } from "./cut.js";
import type { Content, Permission, ToolCall } from "./types.js";

export type HookEvent =
  | "SessionStart"
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PostToolUse"
  | "PostToolUseFailure"
  | "Stop"
  | "PreCompact"
  | "PostCompact"
  | "SessionEnd";

export const HOOK_EVENTS: readonly HookEvent[] = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "PreCompact",
  "PostCompact",
  "SessionEnd",
];

/** Gates run one after another in order and may refuse; observers run together and only add context. */
const GATES: ReadonlySet<HookEvent> = new Set(["UserPromptSubmit", "PreToolUse", "Stop", "PreCompact"]);
/** Events whose hooks may end the run (HookResult.stop). */
const TOOL_EVENTS: ReadonlySet<HookEvent> = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);

export interface HookInput {
  event: HookEvent;
  /** Path of the agent the event belongs to: "agent", or "agent/explore#2" for a sub-agent. */
  agent: string;
  /** The executor's working directory. */
  cwd: string;
  /** SessionStart: a new conversation, one resumed from a log, or a new epoch after a compaction. */
  source?: "startup" | "resume" | "compact";
  /** PreCompact / PostCompact: asked for, or because the conversation did not fit ("auto"). */
  trigger?: "manual" | "auto";
  /** PreCompact: the user's focus for a manual compaction. */
  customInstructions?: string;
  /** PostCompact: the summary. */
  summary?: string;
  /** UserPromptSubmit: the prompt. */
  prompt?: Content;
  /** UserPromptSubmit: the prompt was sent into a running task. Refused, it is left out and the task goes on. */
  steer?: true;
  /** Tool events: the call, with the input as rewritten by earlier hooks. */
  call?: ToolCall;
  tool?: { name: string; permission: Permission };
  /** PostToolUse / PostToolUseFailure: the output as text. */
  output?: string;
  /**
   * PostToolUseFailure for a call that never ran: its input did not validate, the tool is unknown, the input was
   * cut off at max_tokens, a PreToolUse hook refused it, or it was denied. Absent when the tool ran and failed.
   */
  refused?: "invalid" | "unknown" | "cut" | "hook" | "denied";
  /** Stop: whether a Stop hook already kept this run going. */
  stopHookActive?: boolean;
  /** Stop: the text of the model's last message. */
  lastMessage?: string;
  /** SessionEnd: why the session ends ("exit", "new", "clear", ...). */
  reason?: string;
}

/** What a hook asks for. Nothing (undefined) means no opinion. */
export type HookResult =
  | undefined
  | null
  // biome-ignore lint/suspicious/noConfusingVoidType: a hook written as a block with no return statement returns void
  | void
  | {
      /** UserPromptSubmit, PreToolUse: refuse with this reason. Stop: keep going, with this as the model's next input. */
      block?: string;
      /** PreToolUse: send the call through approval even if it would run without (see CanUseTool's `ask`). */
      ask?: string;
      /** PreToolUse: run the call with this input instead; it is validated again. */
      input?: unknown;
      /** Context for the model, added before its next turn as a notice. */
      context?: string;
      /**
       * Tool events (PreToolUse, PostToolUse, PostToolUseFailure): end the run with this reason once the results of
       * the current calls are in (stop reason "blocked"). It does not refuse a call by itself. Claude Code's
       * `continue: false`.
       */
      stop?: string;
    };

export interface Hook {
  /** Shown in events and the log. Default: "<event>#<n>". */
  name?: string;
  event: HookEvent;
  /**
   * Which calls it runs for. Tool events match the tool name, SessionStart the source, SessionEnd the reason:
   * an exact name, "a|b|c", or else a regular expression matched against the whole name. Default: all.
   */
  matcher?: string;
  /** Whether it counts now. Asked each time, before its matcher is looked at: false skips the hook. It must not throw. Default: it does. */
  active?(): boolean;
  /** Seconds, 1 to 600. Default 60. */
  timeout?: number;
  /**
   * What a failure means (a throw, a timeout, a bad result): "continue" ignores it (it is still logged), "block"
   * turns it into a refusal of the prompt or call, or for Stop into keeping the run going. Default "continue".
   */
  onFailure?: "continue" | "block";
  run(input: HookInput, signal: AbortSignal): HookResult | Promise<HookResult>;
}

/** A hook's effect, as logged. Only hooks that did something are logged. (A type, like the other log events.) */
export type HookRecord = {
  type: "hook";
  event: HookEvent;
  name: string;
  /** What it fired for: a tool call id, a model message id (Stop), "prompt:<n>", "steer:<n>", "session". */
  id: string;
  /** It fired for a message sent into the running task. With `block`, that message was left out. */
  steer?: true;
  block?: string;
  ask?: string;
  input?: unknown;
  context?: string;
  /** The run ends after the current calls, for this reason. */
  stop?: string;
  /** Why the hook failed. With onFailure "block", `block` says so too. */
  failed?: string;
};

export const HOOK_LIMITS = {
  /** Default timeout, seconds. */
  timeout: 60,
  maxTimeout: 600,
  /** All SessionEnd hooks together, milliseconds: the process is on its way out. */
  sessionEnd: 1500,
  /** Characters of context per hook. */
  context: 10_000,
  /** Characters of a block or ask reason. */
  reason: 4_000,
  /** Consecutive Stop blocks per run before the run ends anyway. */
  stopBlocks: 8,
};

const cap = (text: string, max: number, what: string): string =>
  text.length <= max ? text : `${startOf(text, max)}\n[${what} cut at ${max} characters]`;

const matchers = new WeakMap<Hook, (name: string) => boolean>();

function compile(hook: Hook): (name: string) => boolean {
  const m = hook.matcher;
  if (m === undefined || m === "" || m === "*") return () => true;
  if (/^[\w.-]+(\|[\w.-]+)*$/.test(m)) {
    const names = new Set(m.split("|"));
    return (name) => names.has(name);
  }
  const re = new RegExp(`^(?:${m})$`);
  return (name) => re.test(name);
}

const nameOf = (hook: Hook, i: number): string => hook.name ?? `${hook.event}#${i + 1}`;

/** Check hooks when an agent is made, so a bad matcher or event is an error up front, not a silent no-match. */
export function checkHooks(hooks: readonly Hook[]): void {
  hooks.forEach((h, i) => {
    const name = h?.name ?? `hook #${i + 1}`;
    if (!h || typeof h.run !== "function") throw new TypeError(`Hook ${name}: run must be a function.`);
    if (!HOOK_EVENTS.includes(h.event)) throw new TypeError(`Hook ${name}: unknown event ${JSON.stringify(h.event)}.`);
    if (h.timeout !== undefined && !(typeof h.timeout === "number" && h.timeout >= 1 && h.timeout <= HOOK_LIMITS.maxTimeout))
      throw new TypeError(`Hook ${name}: timeout must be 1 to ${HOOK_LIMITS.maxTimeout} seconds.`);
    if (h.onFailure !== undefined && h.onFailure !== "continue" && h.onFailure !== "block")
      throw new TypeError(`Hook ${name}: onFailure must be "continue" or "block".`);
    if (h.matcher !== undefined && typeof h.matcher !== "string") throw new TypeError(`Hook ${name}: matcher must be a string.`);
    try {
      matchers.set(h, compile(h));
    } catch (err) {
      throw new TypeError(`Hook ${name}: invalid matcher ${JSON.stringify(h.matcher)}: ${(err as Error).message}`);
    }
  });
}

/** The name a hook's matcher is checked against, for an event. */
function subject(input: HookInput): string | undefined {
  if (input.call) return input.call.name;
  if (input.event === "SessionStart") return input.source;
  if (input.event === "SessionEnd") return input.reason;
  if (input.event === "PreCompact" || input.event === "PostCompact") return input.trigger;
  return undefined;
}

class Failure extends Error {}

/** Run one hook under its timeout and the run's signal, or not at all once that has aborted. Returns its result, or throws a Failure. */
async function invoke(hook: Hook, input: HookInput, signal: AbortSignal, budgetMs?: number): Promise<HookResult> {
  const ms = Math.min((hook.timeout ?? HOOK_LIMITS.timeout) * 1000, budgetMs ?? Number.POSITIVE_INFINITY);
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopped = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Failure(`timed out after ${ms / 1000} s`)); // first: aborting below rejects too
      ctrl.abort();
    }, ms);
    ctrl.signal.addEventListener("abort", () => reject(new Failure(signal.aborted ? "interrupted" : "stopped")), { once: true });
  });
  stopped.catch(() => {});
  const start = () => {
    if (signal.aborted) throw new Failure("interrupted"); // before this call, or since it: the listener above misses the first
    return hook.run(structuredClone(input), ctrl.signal);
  };
  try {
    const result = await Promise.race([Promise.resolve().then(start), stopped]);
    if (result === undefined || result === null) return undefined;
    const r = result as Record<string, unknown>;
    const bad = typeof r !== "object" || ["block", "ask", "context", "stop"].some((k) => r[k] !== undefined && typeof r[k] !== "string");
    if (bad) throw new Failure("returned something other than { block?, ask?, input?, context?, stop? } with string reasons");
    return result;
  } catch (err) {
    throw err instanceof Failure ? err : new Failure(err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    ctrl.abort();
  }
}

export interface HookOutcome {
  /** Refused (gates), or for Stop: keep going with this. */
  block?: string;
  /** PreToolUse: approval wanted, with this reason. */
  ask?: string;
  /** PreToolUse: the input after every rewrite, when some hook rewrote it. */
  input?: unknown;
  /** Tool events: end the run after the current calls, for this reason (the first hook's). */
  stop?: string;
  /** One per hook that did something, in hook order. */
  records: HookRecord[];
}

export interface DispatchOptions {
  /** Id the records carry (see HookRecord.id). */
  id: string;
  /** PreToolUse: check a rewritten input; returns an error message, or null when valid. */
  check?: (input: unknown) => string | null;
  /** Milliseconds for all the hooks together (SessionEnd). */
  budgetMs?: number;
}

/**
 * Run the hooks for one event. Gates run in order: each sees the input as rewritten so far, and the first
 * refusal ends the chain. Observers run together; their records keep hook order. Once the signal has aborted no
 * hook starts. Interruption is not a failure: the caller sees `signal.aborted` and stops.
 */
export async function dispatch(hooks: readonly Hook[], input: HookInput, signal: AbortSignal, opts: DispatchOptions): Promise<HookOutcome> {
  const name = subject(input);
  const matching = hooks
    .map((hook, i) => ({ hook, name: nameOf(hook, i) }))
    .filter(({ hook }) => {
      if (hook.event !== input.event || hook.active?.() === false) return false;
      let match = matchers.get(hook);
      if (!match) matchers.set(hook, (match = compile(hook)));
      return name === undefined || match(name);
    });
  const out: HookOutcome = { records: [] };
  if (!matching.length) return out;
  const deadline = opts.budgetMs === undefined ? undefined : Date.now() + opts.budgetMs;
  const budget = () => (deadline === undefined ? undefined : Math.max(1, deadline - Date.now()));

  const settle = async (hook: Hook, hookName: string, current: HookInput): Promise<HookRecord | null> => {
    const record: HookRecord = { type: "hook", event: input.event, name: hookName, id: opts.id, ...(input.steer ? { steer: true } : {}) };
    let result: HookResult;
    try {
      result = await invoke(hook, current, signal, budget());
    } catch (err) {
      if (signal.aborted) return null;
      record.failed = (err as Error).message;
      if (hook.onFailure === "block" && GATES.has(input.event))
        record.block = cap(`Hook "${hookName}" failed: ${record.failed}`, HOOK_LIMITS.reason, "reason");
      return record;
    }
    if (!result) return null;
    // Context needs a next turn: not after Stop (unless it blocks, which carries its own text), PostCompact or
    // SessionEnd. A PreCompact hook's context is instructions for the summary.
    const later = input.event !== "Stop" && input.event !== "SessionEnd" && input.event !== "PostCompact";
    if (later && result.context?.trim()) record.context = cap(result.context, HOOK_LIMITS.context, "hook context");
    if (GATES.has(input.event) && result.block !== undefined) record.block = cap(result.block || "No reason given.", HOOK_LIMITS.reason, "reason");
    if (input.event === "PreToolUse" && result.ask !== undefined)
      record.ask = cap(result.ask || "A hook asked for approval.", HOOK_LIMITS.reason, "reason");
    if (input.event === "PreToolUse" && result.input !== undefined) record.input = structuredClone(result.input);
    if (TOOL_EVENTS.has(input.event) && result.stop !== undefined)
      record.stop = cap(result.stop || "A hook stopped the run.", HOOK_LIMITS.reason, "reason");
    const effect =
      record.context !== undefined ||
      record.block !== undefined ||
      record.ask !== undefined ||
      record.input !== undefined ||
      record.stop !== undefined;
    return effect ? record : null;
  };

  if (!GATES.has(input.event)) {
    const records = await Promise.all(matching.map(({ hook, name }) => settle(hook, name, input)));
    out.records = records.filter((r): r is HookRecord => r !== null);
    out.stop = out.records.find((r) => r.stop)?.stop;
    if (out.stop === undefined) delete out.stop;
    return out;
  }

  let call = input.call;
  for (const { hook, name } of matching) {
    if (signal.aborted) break;
    const record = await settle(hook, name, call ? { ...input, call } : input);
    if (!record) continue;
    if (record.input !== undefined && call && !record.block) {
      const invalid = opts.check?.(record.input);
      if (invalid) record.block = cap(`Hook rewrite invalid: ${invalid}`, HOOK_LIMITS.reason, "reason");
      else call = { ...call, input: record.input };
    }
    out.records.push(record);
    out.ask ??= record.ask;
    out.stop ??= record.stop;
    if (record.block) {
      out.block = record.block;
      break;
    }
  }
  if (call && call !== input.call) out.input = call.input;
  return out;
}

/** The outcome of records logged earlier (replay): the same effects, with nothing run. */
export function outcomeOf(records: readonly HookRecord[]): HookOutcome {
  const out: HookOutcome = { records: records.map((r) => structuredClone(r)) };
  for (const r of records) {
    if (r.input !== undefined && !r.block) out.input = structuredClone(r.input);
    out.ask ??= r.ask;
    out.block ??= r.block;
    out.stop ??= r.stop;
  }
  return out;
}

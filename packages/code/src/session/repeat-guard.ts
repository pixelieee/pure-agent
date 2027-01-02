// The repeat guard: when a tool keeps returning the same result for the same input, tell the model so, and in the
// end stop the run. Built on hooks (PostToolUse, PostToolUseFailure with `refused`, HookResult.stop), so it lives
// outside core and its notices are ordinary hook context after the tool results: the cached prefix never changes.
// The numbers follow kimi-cli, Kimi Code and DeepSeek Harness (3/5/8, a final notice at 12, a stop on the 13th);
// see research/synthesis/loop-detection.md.
import { createHash } from "node:crypto";
import type { Hook, HookInput, HookResult } from "@pure-agent/core";
import { CHECKLIST } from "./checklist.js";

export interface RepeatGuardOptions {
  /** Repeats in a row that add a notice for the model; the last is the final one. Default [3, 5, 8, 12]. */
  notices?: number[];
  /** Repeats in a row that end the run; false never ends it. Default 13. Must be above the last notice. */
  stopAt?: number | false;
  /** Tools that neither count nor break a streak (bookkeeping), besides `checklist`. Default none. */
  exempt?: string[];
  /** Tools whose successful call clears the streak (waiting for something). Default none. */
  resetAfter?: string[];
}

export const REPEAT_GUARD_DEFAULTS = { notices: [3, 5, 8, 12], stopAt: 13 } as const;

/** JSON with the keys of every object sorted, so {a,b} and {b,a} are the same input. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

/** The input that counts: a command is the same one whatever it is said to be for. */
function counted({ name, input }: { name: string; input: unknown }): unknown {
  if (name !== "shell" || !input || typeof input !== "object") return input;
  const { description: _, ...rest } = input as Record<string, unknown>;
  return rest;
}

const preview = (input: unknown): string => {
  const s = canonical(input);
  return s.length <= 200 ? s : `${s.slice(0, 199)}…`;
};

function noticeText(tool: string, input: unknown, n: number, which: "first" | "middle" | "final", stops: boolean): string {
  const final = which === "final";
  if (final)
    return `\`${tool}\` has returned the same result for the same input ${n} times in a row.${stops ? " If the next call is the same again, the run stops." : ""} Answer now instead: what you found, what is blocking you, and what you need from the user.`;
  if (which === "first")
    return `The last ${n} \`${tool}\` calls had the same input and returned the same result, so another identical call will return it again. Use the result you have, change the input, or take a different step. If you are deliberately waiting for something to change, say what it is.`;
  return `\`${tool}\` has returned the same result for the same input ${n} times in a row (input: \`${preview(input)}\`). Repeating it will not change the result. Act on what you have, try a different approach, or tell the user what is blocking you and what you need.`;
}

/**
 * Hooks that count, per agent (each sub-agent separately), how many calls in a row had the same tool, input,
 * result and error state. Failed and refused calls count too: the same invalid call is the most common loop. A new
 * prompt or a compaction starts the count again. Throws on bad options.
 */
export function repeatGuard(opts: RepeatGuardOptions = {}): Hook[] {
  const notices = opts.notices ?? [...REPEAT_GUARD_DEFAULTS.notices];
  const stopAt = opts.stopAt ?? REPEAT_GUARD_DEFAULTS.stopAt;
  const whole = (n: unknown) => Number.isInteger(n) && (n as number) >= 2;
  if (!Array.isArray(notices) || !notices.every(whole) || notices.some((n, i) => i > 0 && n <= notices[i - 1]!))
    throw new TypeError("repeatGuard.notices must be whole numbers of 2 or more, in ascending order");
  if (stopAt !== false && (!whole(stopAt) || (notices.length > 0 && stopAt <= notices.at(-1)!)))
    throw new TypeError("repeatGuard.stopAt must be false, or a whole number above the last notice");
  const exempt = new Set([CHECKLIST, ...(opts.exempt ?? [])]);
  const resetAfter = new Set(opts.resetAfter ?? []);
  const streaks = new Map<string, { key: string; n: number }>();

  const count = (i: HookInput): HookResult => {
    const call = i.call;
    if (!call || exempt.has(call.name)) return;
    const failed = i.event === "PostToolUseFailure";
    if (!failed && resetAfter.has(call.name)) return void streaks.delete(i.agent);
    const result = createHash("sha256")
      .update(i.output ?? "")
      .digest("hex");
    const key = `${call.name}\0${canonical(counted(call))}\0${result}\0${failed}`;
    const last = streaks.get(i.agent);
    const n = last?.key === key ? last.n + 1 : 1;
    streaks.set(i.agent, { key, n });
    if (stopAt !== false && n >= stopAt) return { stop: `\`${call.name}\` returned the same result for the same input ${n} times in a row.` };
    const at = notices.indexOf(n);
    if (at < 0) return;
    const which = at === 0 ? "first" : at === notices.length - 1 ? "final" : "middle";
    return { context: noticeText(call.name, counted(call), n, which, stopAt !== false) };
  };
  const name = "repeat-guard";
  return [
    { name, event: "PostToolUse", run: count },
    { name, event: "PostToolUseFailure", run: count },
    { name, event: "UserPromptSubmit", run: ({ steer }) => void (steer || streaks.clear()) },
    { name, event: "PostCompact", run: (i) => void streaks.delete(i.agent) },
  ];
}

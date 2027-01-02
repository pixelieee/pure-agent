// The plain line prompt (--plain, TERM=dumb, or a one-shot task in a terminal that needs an approval):
// readline with Tab completion of slash commands and, where the terminal can move the cursor, a live menu.
import readline from "node:readline/promises";
import type { Answer, AskUser } from "@pure-agent/core";
import { complete } from "../../commands/parse.js";
import { asksEachTime } from "../../session/swarm-options.js";
import type { Approve, ModeContext } from "../context.js";
import { c } from "../../common/terminal-text.js";
import { previewCall } from "../render.js";
import { attachMenu, type Menu } from "./menu.js";

export class LineInput {
  private rl: readline.Interface | null = null;
  private menuRef: Menu | null = null;

  /** @param onInterrupt Ctrl+C at the prompt. */
  constructor(private readonly onInterrupt: () => void) {}

  get menu(): Menu | null {
    return this.menuRef;
  }

  /** The readline interface, made on first use. */
  get(): readline.Interface {
    if (!this.rl) {
      // The live menu needs a terminal that understands cursor moves; otherwise Tab lists the commands.
      const live = process.stdin.isTTY === true && process.stdout.isTTY === true && process.env.TERM !== "dumb";
      this.rl = readline.createInterface({ input: process.stdin, output: process.stdout, completer: (line: string) => complete(line, live) });
      this.rl.on("SIGINT", this.onInterrupt);
      if (live) this.menuRef = attachMenu(this.rl, { input: process.stdin, output: process.stdout }, { name: c.cyan, desc: c.gray });
    }
    return this.rl;
  }

  close(): void {
    this.rl?.close();
  }
}

const tails = new WeakMap<readline.Interface, Promise<void>>();

async function withLine<T>(rl: readline.Interface, signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  if (signal.aborted) throw new Error("interrupted");
  const prev = tails.get(rl);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  // A cancelled waiter can release its gate early, but its successors still have to wait for the active reader.
  const tail = prev ? prev.then(() => gate) : gate;
  tails.set(rl, tail);
  try {
    if (prev) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(new Error("interrupted"));
        signal.addEventListener("abort", onAbort, { once: true });
        prev.then(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        });
      });
    }
    if (signal.aborted) throw new Error("interrupted");
    return await fn();
  } finally {
    release();
    tail.then(() => {
      if (tails.get(rl) === tail) tails.delete(rl);
    });
  }
}

// readline writes a newline on cancellation. A broken output would throw before the question rejects.
function abortQuestion(rl: readline.Interface, ac: AbortController): void {
  const output = Object.getOwnPropertyDescriptor(rl, "output");
  if (!output?.writable || !Reflect.set(rl, "output", undefined)) return ac.abort();
  try {
    ac.abort();
  } finally {
    Reflect.set(rl, "output", output.value);
  }
}

async function askLine(rl: readline.Interface, prompt: string, signal: AbortSignal): Promise<string | null> {
  if (signal.aborted) throw new Error("interrupted");
  if ((rl as { closed?: boolean }).closed) return null;
  // readline emits close on EOF without settling a pending question.
  const ac = new AbortController();
  const onAbort = () => abortQuestion(rl, ac);
  let closed = false;
  const onClose = () => {
    closed = true;
    abortQuestion(rl, ac);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  rl.once?.("close", onClose);
  try {
    return await rl.question(prompt, { signal: ac.signal });
  } catch (err) {
    if (signal.aborted) throw new Error("interrupted");
    if (closed || (rl as { closed?: boolean }).closed || (err as { code?: unknown })?.code === "ERR_USE_AFTER_CLOSE") return null;
    abortQuestion(rl, ac);
    throw err;
  } finally {
    signal.removeEventListener("abort", onAbort);
    rl.off?.("close", onClose);
  }
}

/**
 * Ask on the line prompt: y, n, or a (always: that permission runs without asking from then on). A hook's ask
 * (a protected path, say) is asked every time, so it has no "always" and shows its reason; so is a worker's MCP call.
 */
export const askOnLine =
  (ctx: ModeContext): Approve =>
  async (call, tool, signal, opts) => {
    if (signal.aborted) throw new Error("interrupted");
    const ask = opts?.ask ?? asksEachTime(call.name, opts?.from);
    const rl = ctx.lines.get();
    return withLine(rl, signal, async () => {
      if ((rl as { closed?: boolean }).closed) return false;
      ctx.renderer.newline();
      if (opts?.from)
        console.log(c.magenta(`worker ${opts.from} asks${ctx.session.swarm?.worktreeOf(opts.from.split("/")[0]!) ? ", in its own worktree" : ""}:`));
      console.log(previewCall(call));
      if (ask) console.log(c.yellow(`  ${ask}`));
      const line = await askLine(rl, c.yellow(ask ? "  Allow? [y/N] " : "  Allow? [y/N/a=always] "), signal);
      if (line === null) return false;
      const answer = line.trim().toLowerCase();
      if (!ask && (answer === "a" || answer === "always")) {
        ctx.allowed.add(tool.permission);
        return true;
      }
      return answer === "y" || answer === "yes";
    });
  };

/**
 * Ask ask_user's questions on the line prompt, one at a time: a number picks an option, "1,3" picks several
 * (where allowed), other text is a typed answer, an empty line skips. Ctrl+D (end of input) dismisses them all.
 */
export const askQuestionsOnLine =
  (ctx: ModeContext): AskUser =>
  async (questions, signal) => {
    if (signal.aborted) throw new Error("interrupted");
    const rl = ctx.lines.get();
    return withLine<Answer>(rl, signal, async () => {
      const answers: string[][] = [];
      for (const q of questions) {
        if ((rl as { closed?: boolean }).closed) return { dismissed: true };
        if (answers.length === 0) ctx.renderer.newline();
        const options = q.options ?? [];
        console.log(`${q.header ? c.gray(`${q.header} · `) : ""}${q.question}`);
        options.forEach((o, i) => console.log(`  ${i + 1}. ${o.label}${o.description ? c.gray(` · ${o.description}`) : ""}`));
        const how = options.length ? (q.multiSelect ? "numbers like 1,3, or your own answer" : "a number, or your own answer") : "your answer";
        let line: string | null;
        try {
          line = await askLine(rl, c.yellow(`  Answer (${how}; empty skips): `), signal);
        } catch {
          if (signal.aborted) throw new Error("interrupted");
          return { dismissed: true };
        }
        if (line === null) return { dismissed: true };
        answers.push(parseLineAnswer(line, options, !!q.multiSelect));
      }
      return { answers };
    });
  };

/** A line typed in answer to one question: option numbers, or text of your own; empty skips. */
export function parseLineAnswer(line: string, options: readonly { label: string }[], multi: boolean): string[] {
  const t = line.trim();
  if (!t) return [];
  const nums = /^\d+(\s*,\s*\d+)*$/.test(t) ? t.split(",").map((n) => Number(n.trim()) - 1) : null;
  if (nums?.every((n) => n >= 0 && n < options.length) && (multi || nums.length === 1)) return [...new Set(nums)].map((n) => options[n]!.label);
  return [t];
}

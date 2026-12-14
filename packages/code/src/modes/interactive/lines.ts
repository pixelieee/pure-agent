// The plain line prompt (--plain, TERM=dumb, or a one-shot task in a terminal that needs an approval):
// readline with Tab completion of slash commands and, where the terminal can move the cursor, a live menu.
import readline from "node:readline/promises";
import type { AskUser, CanUseTool } from "@pure-agent/core";
import { complete } from "../../commands/parse.js";
import type { ModeContext } from "../context.js";
import { c, previewCall } from "../render.js";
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

/**
 * Ask on the line prompt: y, n, or a (always: that permission runs without asking from then on). A hook's ask
 * (a protected path, say) is asked every time, so it has no "always" and shows its reason.
 */
export const askOnLine =
  (ctx: ModeContext): CanUseTool =>
  async (call, tool, signal, opts) => {
    ctx.renderer.newline();
    console.log(previewCall(call));
    if (opts?.ask) console.log(c.yellow(`  ${opts.ask}`));
    const answer = (await ctx.lines.get().question(c.yellow(opts?.ask ? "  Allow? [y/N] " : "  Allow? [y/N/a=always] "), { signal }))
      .trim()
      .toLowerCase();
    if (!opts?.ask && (answer === "a" || answer === "always")) {
      ctx.allowed.add(tool.permission);
      return true;
    }
    return answer === "y" || answer === "yes";
  };

/**
 * Ask ask_user's questions on the line prompt, one at a time: a number picks an option, "1,3" picks several
 * (where allowed), other text is a typed answer, an empty line skips. Ctrl+D (end of input) dismisses them all.
 */
export const askQuestionsOnLine =
  (ctx: ModeContext): AskUser =>
  async (questions, signal) => {
    ctx.renderer.newline();
    const answers: string[][] = [];
    for (const q of questions) {
      const options = q.options ?? [];
      console.log(`${q.header ? c.gray(`${q.header} · `) : ""}${q.question}`);
      options.forEach((o, i) => console.log(`  ${i + 1}. ${o.label}${o.description ? c.gray(` · ${o.description}`) : ""}`));
      const how = options.length ? (q.multiSelect ? "numbers like 1,3, or your own answer" : "a number, or your own answer") : "your answer";
      let line: string;
      try {
        line = (await ctx.lines.get().question(c.yellow(`  Answer (${how}; empty skips): `), { signal })).trim();
      } catch {
        if (signal.aborted) throw new Error("interrupted");
        return { dismissed: true };
      }
      answers.push(parseLineAnswer(line, options, !!q.multiSelect));
    }
    return { answers };
  };

/** A line typed in answer to one question: option numbers, or text of your own; empty skips. */
export function parseLineAnswer(line: string, options: readonly { label: string }[], multi: boolean): string[] {
  const t = line.trim();
  if (!t) return [];
  const nums = /^\d+(\s*,\s*\d+)*$/.test(t) ? t.split(",").map((n) => Number(n.trim()) - 1) : null;
  if (nums?.every((n) => n >= 0 && n < options.length) && (multi || nums.length === 1)) return [...new Set(nums)].map((n) => options[n]!.label);
  return [t];
}

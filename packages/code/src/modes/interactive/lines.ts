// The plain line prompt (--plain, TERM=dumb, or a one-shot task in a terminal that needs an approval):
// readline with Tab completion of slash commands and, where the terminal can move the cursor, a live menu.
import readline from "node:readline/promises";
import type { CanUseTool } from "@pure-agent/core";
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

/** Ask on the line prompt: y, n, or a (always: that permission runs without asking from then on). */
export const askOnLine =
  (ctx: ModeContext): CanUseTool =>
  async (call, tool, signal) => {
    ctx.renderer.newline();
    console.log(previewCall(call));
    const answer = (await ctx.lines.get().question(c.yellow("  Allow? [y/N/a=always] "), { signal })).trim().toLowerCase();
    if (answer === "a" || answer === "always") {
      ctx.allowed.add(tool.permission);
      return true;
    }
    return answer === "y" || answer === "yes";
  };

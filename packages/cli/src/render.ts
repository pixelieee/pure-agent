// Human-readable terminal rendering of an envelope stream.
import type { Envelope, ToolCall } from "@pure-agent/core";

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: string) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
export const c = {
  bold: paint("1"),
  red: paint("31"),
  green: paint("32"),
  yellow: paint("33"),
  blue: paint("34"),
  magenta: paint("35"),
  cyan: paint("36"),
  gray: paint("90"),
};

/**
 * Text from the model or a tool, made safe for the terminal: control characters other than newline
 * and tab are shown as visible escapes, so output can't move the cursor, retitle the window, write
 * the clipboard (OSC 52) or redraw an approval prompt.
 */
export const safe = (s: string) =>
  s.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, (ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 ? "^" + String.fromCharCode(code + 64) : code === 0x7f ? "^?" : `\\x${code.toString(16)}`;
  });

const oneLine = (s: string, max = 100) => {
  const line = safe(s).replace(/\s+/g, " ").trim();
  return line.length > max ? line.slice(0, max) + "…" : line;
};

export function summarizeInput(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const o = input as Record<string, unknown>;
  const key = ["command", "path", "pattern", "task"].find((k) => typeof o[k] === "string");
  return oneLine(key ? String(o[key]) : JSON.stringify(o), 120);
}

/** What a write/exec call will do, shown before asking for approval. */
export function previewCall(call: ToolCall): string {
  const raw = (call.input ?? {}) as Record<string, unknown>;
  const o = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, typeof v === "string" ? safe(v) : v])) as Record<string, any>;
  const clip = (lines: string[], max = 30) => (lines.length > max ? [...lines.slice(0, max), c.gray(`  … ${lines.length - max} more lines`)] : lines);
  if (call.name === "edit" && typeof o.old_text === "string") {
    const diff = [
      ...String(o.old_text).split("\n").map((l) => c.red(`  - ${l}`)),
      ...String(o.new_text ?? "").split("\n").map((l) => c.green(`  + ${l}`)),
    ];
    return `${c.bold(`edit ${o.path}`)}${o.replace_all ? c.gray(" (all occurrences)") : ""}\n${clip(diff).join("\n")}`;
  }
  if (call.name === "write" && typeof o.content === "string") {
    const lines = String(o.content).split("\n");
    return `${c.bold(`write ${o.path}`)} ${c.gray(`(${lines.length} lines)`)}\n${clip(lines.map((l) => c.green(`  + ${l}`)), 15).join("\n")}`;
  }
  if (call.name === "shell") return `${c.bold("shell")}\n  ${c.cyan(`$ ${o.command}`)}`;
  return `${c.bold(safe(call.name))} ${c.gray(safe(JSON.stringify(call.input)))}`;
}

export class PrettyRenderer {
  private stream: "text" | "thinking" | null = null;
  private atLineStart = true;

  constructor(private readonly root: string) {}

  private out(s: string) {
    if (!s) return;
    process.stdout.write(s);
    this.atLineStart = s.endsWith("\n");
  }

  /** Move to a fresh line (before printing anything else, e.g. an approval prompt). */
  newline() {
    if (!this.atLineStart) this.out("\n");
    this.stream = null;
  }

  render({ agent, event: ev }: Envelope) {
    const nested = agent !== this.root;
    const tag = nested ? c.magenta(`[${agent.slice(this.root.length + 1)}] `) : "";
    switch (ev.type) {
      case "thinking":
        if (nested) return;
        if (this.stream !== "thinking") {
          this.newline();
          this.out(c.gray("✻ "));
          this.stream = "thinking";
        }
        this.out(c.gray(safe(ev.delta)));
        return;
      case "text":
        if (nested) return; // sub-agents report through their tool result
        if (this.stream !== "text") {
          const afterThinking = this.stream === "thinking";
          this.newline();
          if (afterThinking) this.out("\n");
          this.stream = "text";
        }
        this.out(safe(ev.delta));
        return;
      case "tool_call":
        this.newline();
        this.out(`${tag}${c.cyan(`⚙ ${safe(ev.name)}`)} ${c.gray(summarizeInput(ev.input))}\n`);
        return;
      case "tool_result": {
        this.newline();
        if (ev.isError) this.out(`${tag}${c.red(`  ✗ ${oneLine(ev.output, 200)}`)}\n`);
        else {
          const lines = ev.output.split("\n");
          this.out(`${tag}${c.gray(`  ↳ ${oneLine(lines[0] ?? "")}${lines.length > 1 ? ` (+${lines.length - 1} lines)` : ""}`)}\n`);
        }
        return;
      }
      case "retry":
        this.newline();
        this.out(`${tag}${c.yellow(`  (retrying turn: ${oneLine(ev.reason)})`)}\n`);
        return;
      case "fallback":
        this.newline();
        this.out(`${tag}${c.gray(`  (${ev.from} declined; continued on ${ev.to})`)}\n`);
        return;
      case "done": {
        this.newline();
        if (nested) {
          this.out(`${tag}${c.gray(`done · ${ev.stopReason} · ${ev.turns} turns`)}\n`);
          return;
        }
        if (ev.stopReason !== "end_turn") this.out(c.yellow(`[stopped: ${ev.stopReason}]`) + "\n");
        const u = ev.usage;
        this.out(
          c.gray(`· ${ev.turns} turn${ev.turns === 1 ? "" : "s"} · in ${u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens} (cached ${u.cacheReadTokens}) · out ${u.outputTokens}`) + "\n",
        );
        return;
      }
    }
  }
}

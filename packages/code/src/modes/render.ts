// Human-readable terminal rendering of an envelope stream.
import { editsOf, outputText, type Envelope, type ToolCall } from "@pure-agent/core";
import { c, safe } from "../common/terminal-text.js";

const oneLine = (s: string, max = 100) => {
  // Cut first: the text can be a whole file, and this runs at each event.
  const text = s.trimStart();
  const head = text.slice(0, max * 20);
  const line = safe(head).replace(/\s+/g, " ").trim();
  return line.length > max || head.length < text.length ? line.slice(0, max) + "…" : line;
};

/** A call's input in a line of at most `max` characters: its command, file or task. */
export function summarizeInput(input: unknown, max = 120): string {
  if (!input || typeof input !== "object") return "";
  const o = input as Record<string, unknown>;
  // send and stop, to a swarm's worker; not any tool that has such a field among others.
  const swarm = typeof o.to === "string" && Object.keys(o).every((k) => k === "to" || k === "message") ? ["message", "to"] : [];
  const key = ["command", "path", "pattern", "task", ...swarm].find((k) => typeof o[k] === "string");
  const who = key === "task" ? o.name : key === "message" ? o.to : undefined;
  return oneLine(key ? `${typeof who === "string" ? `${who}: ` : ""}${o[key]}` : JSON.stringify(o), max);
}

/**
 * Characters that draw as nothing or as a blank cell: whitespace (Unicode blanks included),
 * format characters, combining marks, filler letters that render empty (Hangul fillers, braille
 * blank, Khmer inherent vowels), and characters a font may draw as nothing (unassigned,
 * private use, U+FFFC, U+1D159). Not control and direction-changing characters and zero-width spaces: those are always
 * written out, however many there are.
 */
const BLANK = String.raw`(?![\x00-\x08\x0b-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2069\ufeff])[\s\p{Cf}\p{Mn}\p{Me}\u115f\u1160\u17b4\u17b5\u2800\u3164\uffa0\ufffc\u{1d159}\p{Cn}\p{Co}]`;
const BLANK_RUN = new RegExp(`(?:${BLANK}){9,}`, "gu");
const ALL_BLANK = new RegExp(`^(?:${BLANK})*$`, "u");
/** Any one character repeated many times, so filler we don't know about can't hide a command either. */
const REPEATED = /(.)\1{31,}/gu;

/** One line of a shell command, safe for the terminal, its padding shortened so the rest of the line stays on screen. */
export function shortenPadding(line: string): string {
  const shown = (s: string) => safe(s).replace(REPEATED, (run, ch: string) => ch + c.gray(` (×${[...run].length}) `));
  let out = "";
  let at = 0;
  for (const m of line.matchAll(BLANK_RUN)) {
    out += shown(line.slice(at, m.index)) + c.gray(` (${[...m[0]].length} blanks) `);
    at = m.index + m[0].length;
  }
  return out + shown(line.slice(at));
}

/** What a write/exec call will do, shown before asking for approval. */
export function previewCall(call: ToolCall): string {
  const raw = (call.input ?? {}) as Record<string, unknown>;
  const o = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, typeof v === "string" ? safe(v) : v])) as Record<string, unknown>;
  const clip = (lines: string[], max = 30) => (lines.length > max ? [...lines.slice(0, max), c.gray(`  … ${lines.length - max} more lines`)] : lines);
  const edits = call.name === "edit" ? editsOf(raw) : [];
  if (edits.length) {
    // Each replacement is clipped on its own, so a long one can't hide the next.
    const diff = edits.flatMap((e, i) => [
      ...(i > 0 ? [c.gray("  …")] : []),
      ...(e.replace_all && edits.length > 1 ? [c.gray("  (all occurrences)")] : []),
      ...clip([
        ...safe(String(e.old_text))
          .split("\n")
          .map((l) => c.red(`  - ${l}`)),
        ...safe(String(e.new_text ?? ""))
          .split("\n")
          .map((l) => c.green(`  + ${l}`)),
      ]),
    ]);
    return `${c.bold(`edit ${o.path}`)}${edits.length > 1 ? c.gray(` (${edits.length} edits)`) : edits[0].replace_all ? c.gray(" (all occurrences)") : ""}\n${diff.join("\n")}`;
  }
  if (call.name === "write" && typeof o.content === "string") {
    const lines = String(o.content).split("\n");
    return `${c.bold(`write ${o.path}`)} ${c.gray(`(${lines.length} lines)`)}\n${clip(
      lines.map((l) => c.green(`  + ${l}`)),
      15,
    ).join("\n")}`;
  }
  if (call.name === "shell") {
    // Everything that will run is shown; nothing is clipped. Only padding is shortened, because
    // that is what could push a command off screen: runs of blank lines, and runs of blank-looking
    // or repeated characters inside a line.
    const lines: string[] = [];
    let blank = 0;
    for (const l of String(raw.command).split("\n")) {
      if (ALL_BLANK.test(l)) {
        blank++;
        continue;
      }
      if (blank) lines.push(c.gray(`    (${blank} blank line${blank > 1 ? "s" : ""})`));
      blank = 0;
      const text = shortenPadding(l);
      lines.push(c.cyan(`  ${lines.length === 0 ? "$" : " "} ${text}`));
    }
    if (blank && lines.length) lines.push(c.gray(`    (${blank} blank line${blank > 1 ? "s" : ""})`));
    const how = raw.service === true ? "(goes on after the task)" : raw.background === true ? "(in the background)" : "";
    return `${c.bold("shell")}${how && ` ${c.gray(how)}`}\n${lines.join("\n")}`;
  }
  return `${c.bold(safe(call.name))} ${c.gray(safe(JSON.stringify(call.input)))}`;
}

export class PrettyRenderer {
  private stream: "text" | "thinking" | null = null;
  private atLineStart = true;

  private sink: NodeJS.WriteStream = process.stdout;

  constructor(private readonly root: string) {}

  /** Write to this stream from now on (stderr, when stdout carries only the answer). */
  to(stream: NodeJS.WriteStream): void {
    this.sink = stream;
  }

  private out(s: string) {
    if (!s) return;
    this.sink.write(s);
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
        const output = outputText(ev.output);
        if (ev.isError) this.out(`${tag}${c.red(`  ✗ ${oneLine(output, 200)}`)}\n`);
        else {
          const lines = output.split("\n");
          this.out(`${tag}${c.gray(`  ↳ ${oneLine(lines[0] ?? "")}${lines.length > 1 ? ` (+${lines.length - 1} lines)` : ""}`)}\n`);
        }
        return;
      }
      case "retry":
        this.newline();
        // Providers word their own retries ("retrying (2/4) after 503 busy"); the loop's need a prefix.
        this.out(`${tag}${c.yellow(`  (${/^retrying/.test(ev.reason) ? "" : "retrying turn: "}${oneLine(ev.reason)})`)}\n`);
        return;
      case "hook": {
        const why = ev.failed
          ? `failed: ${ev.failed}`
          : ev.block && ev.event === "UserPromptSubmit"
            ? `refused the prompt: ${ev.block}`
            : ev.block && ev.event === "Stop"
              ? `keeps the task going: ${ev.block}`
              : ev.stop
                ? `stopped the task: ${ev.stop}`
                : "";
        if (!why) return;
        this.newline();
        this.out(
          `${tag}${(ev.failed || ev.stop || ev.event === "UserPromptSubmit" ? c.yellow : c.gray)(`  (hook ${safe(ev.name)} ${oneLine(why, 200)})`)}\n`,
        );
        return;
      }
      case "compaction_start":
        this.newline();
        this.out(`${tag}${c.gray(`  (compacting the conversation: about ${ev.tokens} tokens)`)}\n`);
        return;
      case "compaction":
        this.newline();
        if (ev.ok) this.out(`${tag}${c.gray(`  (compacted: ${ev.tokensBefore} → ${ev.tokensAfter} tokens)`)}\n`);
        else this.out(`${tag}${c.yellow(`  (compaction failed: ${oneLine(ev.error, 200)})`)}\n`);
        return;
      case "fallback":
        this.newline();
        this.out(`${tag}${c.gray(`  (${safe(ev.from)} declined; continued on ${safe(ev.to)})`)}\n`);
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
          c.gray(
            `· ${ev.turns} turn${ev.turns === 1 ? "" : "s"} · in ${u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens} (cached ${u.cacheReadTokens}) · out ${u.outputTokens}`,
          ) + "\n",
        );
        return;
      }
    }
  }
}

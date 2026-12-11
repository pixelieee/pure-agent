// Turns the agent's event stream into transcript blocks. Finished blocks are committed once (into the
// terminal's scrollback, by the caller); what is still moving (streaming text, the thinking timer,
// running tool cards) is drawn by `live()` on every frame. The event types mirror @pure-agent/core's
// Envelope structurally, so this package does not depend on core.
import {
  assistantText, duration, editHunks, errorBlock, interruptNotice, plainText, thinkingBlock, toolCard, turnFooter, userBlock,
  type Look, type TextRenderer, type ToolCardData,
} from "./blocks.js";

export interface AgentEnvelope {
  agent: string;
  time: number;
  event: { type: string } & Record<string, any>;
}

export interface TranscriptOptions {
  look: Look;
  /** Drawable width now (terminal columns − 1). */
  width: () => number;
  /** Commit finished rows above the live region. */
  commit: (rows: string[]) => void;
  /** Markdown renderer for assistant text (plain text until one is given). */
  render?: TextRenderer;
  /** The top-level agent's name; events of nested agents only feed approvals. */
  root?: string;
  now?: () => number;
  /** The text of a file now (undefined when unreadable), so edit and write cards show real line numbers. */
  read?: (path: string) => string | undefined;
  /** Language of shell commands (`sh`, `ps1`), for colouring them. */
  shell?: string;
}

interface Card extends ToolCardData {
  id: string;
  start: number;
}

const STOPPED: Record<string, string> = { max_turns: "hit the turn limit", max_tokens: "hit the output limit", refusal: "the model declined" };

/** Text of a user message: a string, or the first text block of a content array (later ones are notes for the model). */
const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? (content.find((b) => b?.type === "text")?.text ?? "") : "";

export class Transcript {
  /** Context in use after the last model turn, and tokens used in the session. */
  readonly usage = { context: 0, total: 0 };
  private text = "";
  private thinking: { start: number; text: string } | null = null;
  private cards: Card[] = [];
  /** The last block shown collapsed, for Ctrl+O. */
  private collapsed: (() => string[]) | null = null;
  private turn = { start: -1, files: new Set<string>(), commands: 0 };
  private readonly root: string;
  private readonly now: () => number;

  constructor(private readonly o: TranscriptOptions) {
    this.root = o.root ?? "agent";
    this.now = o.now ?? Date.now;
  }

  /** The change an edit or write makes, read from the file before it runs. */
  private hunksOf(name: string, input: unknown) {
    const path = (input as { path?: unknown } | null)?.path;
    if ((name !== "edit" && name !== "write") || typeof path !== "string" || !this.o.read) return undefined;
    return editHunks(name, input, this.o.read(path));
  }

  /** The hunks of a running edit or write card, for its approval prompt. */
  hunks(id: string) {
    return this.cards.find((c) => c.id === id)?.hunks;
  }

  /** True while text, thinking or a tool card is still in progress. */
  get active(): boolean {
    return !!(this.text || this.thinking || this.cards.length);
  }

  /** A reply's first block carries the `●` marker; its later paragraphs hang under it. */
  private speaking = false;

  /** Commit a block: exactly one blank row between blocks, none inside one. */
  private block(rows: string[]): void {
    if (rows.length) this.o.commit(["", ...rows]);
  }

  /** Print the user's message (also how steered and queued messages appear, with their tag). */
  user(text: string, tag?: "steer" | "queued"): void {
    this.speaking = false;
    this.block(userBlock(text, this.o.width(), this.o.look, tag));
  }

  /** Print rows as their own block (notes, command output). */
  print(rows: string[]): void {
    this.block(rows);
  }

  push({ agent, time, event: e }: AgentEnvelope): void {
    if (agent !== this.root) return;
    switch (e.type) {
      case "user":
        if (!e.steer) this.turn = { start: time, files: new Set(), commands: 0 };
        this.flushText();
        this.user(textOf(e.content), e.steer ? "steer" : undefined);
        return;
      case "thinking":
        this.thinking ??= { start: time, text: "" };
        this.thinking.text += e.delta;
        return;
      case "text":
        this.endThinking(time);
        this.text += e.delta;
        this.commitParagraphs();
        return;
      case "tool_call":
        this.endThinking(time);
        this.flushText();
        this.speaking = false;
        this.cards.push({ id: e.id, name: e.name, input: e.input, state: "running", start: time, hunks: this.hunksOf(e.name, e.input) });
        return;
      case "approval_request":
        this.card(e.id, (c) => (c.state = "waiting"));
        return;
      case "approval":
        this.card(e.id, (c) => Object.assign(c, e.allow ? { state: "running", start: time } : { state: "denied", output: e.reason }));
        return;
      case "tool_result":
        this.card(e.id, (c) => {
          if (c.state !== "denied") Object.assign(c, { state: e.isError ? "error" : "ok", output: e.output });
          c.ms = time - c.start;
          if (c.state === "ok" && (c.name === "edit" || c.name === "write")) this.turn.files.add(String((c.input as { path?: string })?.path));
          if (c.name === "shell" && c.state !== "denied") this.turn.commands++;
          this.cards = this.cards.filter((x) => x !== c);
          this.commitCard(c);
        });
        return;
      case "model_response": {
        this.endThinking(time);
        this.flushText();
        const u = e.message?.usage ?? {};
        const input = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        this.usage.context = input + (u.output_tokens ?? 0);
        this.usage.total += input + (u.output_tokens ?? 0);
        return;
      }
      case "retry":
        this.note(`Retrying ${this.o.look.glyphs.separator} ${String(e.reason).split("\n")[0]}`);
        return;
      case "fallback":
        this.note(`${e.from} declined; continued on ${e.to}`);
        return;
      case "done":
        this.flush();
        this.speaking = false;
        if (e.stopReason === "interrupted") this.block(interruptNotice(this.o.look));
        else if (STOPPED[e.stopReason]) this.note(`Stopped: ${STOPPED[e.stopReason]}`, "warning");
        this.block(turnFooter({ ms: this.turn.start < 0 ? 0 : time - this.turn.start, files: this.turn.files.size, commands: this.turn.commands }, this.o.look, this.o.width()));
        return;
    }
  }

  /** Commit whatever is still in progress (end of a run, or an error). */
  flush(): void {
    this.endThinking(this.now());
    this.flushText();
    for (const c of this.cards.splice(0)) this.commitCard({ ...c, state: c.state === "denied" ? "denied" : "error", output: c.output ?? "Cancelled" });
  }

  /** An error the run ended with. */
  error(message: string): void {
    this.flush();
    this.block(errorBlock(message, this.o.width(), this.o.look));
  }

  /** Ctrl+O: print the last collapsed tool output or thinking in full. Returns false if there is none. */
  expand(): boolean {
    if (!this.collapsed) return false;
    this.block(this.collapsed());
    this.collapsed = null;
    return true;
  }

  /** Rows still in progress, for the live region. */
  live(width: number, frame: number): string[] {
    const { theme: t, glyphs: g } = this.o.look;
    const rows: string[] = [];
    if (this.thinking) rows.push("", t.fg("muted", t.italic(`${g.thinking} Thinking ${duration(this.now() - this.thinking.start, false)}`)));
    if (this.text.trim()) rows.push("", ...assistantText(this.text.trimEnd(), width, this.o.look, this.o.render ?? plainText, !this.speaking));
    for (const c of this.cards) rows.push("", ...toolCard({ ...c, ms: this.now() - c.start }, width, this.o.look, { frame, shell: this.o.shell }));
    return rows;
  }

  private card(id: string, f: (c: Card) => void): void {
    const c = this.cards.find((x) => x.id === id);
    if (c) f(c);
  }

  private commitCard(c: Card): void {
    const w = this.o.width();
    const rows = toolCard(c, w, this.o.look, { shell: this.o.shell });
    const full = toolCard(c, w, this.o.look, { expanded: true, shell: this.o.shell });
    if (full.length > rows.length) this.collapsed = () => toolCard(c, this.o.width(), this.o.look, { expanded: true, shell: this.o.shell });
    this.block(rows);
  }

  private note(text: string, tone: "muted" | "warning" = "muted"): void {
    const { theme: t, glyphs: g } = this.o.look;
    this.o.commit([`  ${t.fg("muted", g.result)}  ${t.fg(tone, text)}`]);
  }

  private endThinking(time: number): void {
    if (!this.thinking) return;
    const { start, text } = this.thinking;
    this.thinking = null;
    this.collapsed = () => thinkingBlock(time - start, text, this.o.width(), this.o.look, true);
    this.block(thinkingBlock(time - start, text, this.o.width(), this.o.look));
  }

  /** Commit finished paragraphs of streaming text, but never inside an open code fence. */
  private commitParagraphs(): void {
    let cut = -1;
    let fences = 0;
    const lines = this.text.split("\n");
    for (let i = 0, pos = 0; i < lines.length - 1; pos += lines[i].length + 1, i++) {
      if (/^\s*(```|~~~)/.test(lines[i])) fences++;
      if (fences % 2 === 0 && lines[i] === "" && i > 0 && lines[i - 1] !== "") cut = pos;
    }
    if (cut <= 0) return;
    this.commitText(this.text.slice(0, cut));
    this.text = this.text.slice(cut).replace(/^\n+/, "");
  }

  private flushText(): void {
    if (this.text.trim()) this.commitText(this.text);
    this.text = "";
  }

  private commitText(text: string): void {
    this.block(assistantText(text.replace(/^\n+|\s+$/g, ""), this.o.width(), this.o.look, this.o.render ?? plainText, !this.speaking));
    this.speaking = true;
  }
}

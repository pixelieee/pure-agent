// Turns the agent's event stream into transcript blocks. Finished blocks are committed once (into the
// terminal's scrollback, by the caller); what is still moving (streaming text, the thinking timer,
// running tool cards) is drawn by `live()` on every frame. The event types mirror @pure-agent/core's
// Envelope structurally, so this package does not depend on core.
import {
  assistantText,
  editHunks,
  errorBlock,
  interruptNotice,
  plainText,
  thinkingBlock,
  thinkingRows,
  toolCard,
  turnFooter,
  userBlock,
  type Look,
  type TextRenderer,
  type ToolCardData,
  safe,
  wordWrap,
} from "./blocks.js";
import { Reveal } from "./motion.js";
import { stringWidth } from "./width.js";

/** A token count for a note: 1,234 → "1.2k", 45,678 → "46k". */
const kilo = (n: number): string => (n < 1000 ? String(n) : n < 10_000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`);

export interface AgentEnvelope {
  agent: string;
  time: number;
  // biome-ignore lint/suspicious/noExplicitAny: core's events, mirrored structurally (no dependency); fields are read per type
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
  /** Reveal streamed text smoothly: `tick()` each frame shows the next part (see Reveal). */
  smooth?: boolean;
  /** Paints what moves: the verb of a running tool card (the shimmer). */
  paint?: (text: string) => string;
}

/** Characters of a running call's output kept for its live rows. */
const LIVE_KEEP = 16_000;

interface Card extends ToolCardData {
  id: string;
  start: number;
}

const STOPPED: Record<string, string> = {
  max_turns: "hit the turn limit",
  timeout: "hit the time limit",
  output_invalid: "no valid answer in the asked-for shape",
  max_tokens: "hit the output limit",
  refusal: "the model declined",
  blocked: "a hook stopped it",
};

/** Text of a user message: a string, or the first text block of a content array (later ones are notes for the model). */
const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? (content.find((b) => b?.type === "text")?.text ?? "") : "";

/** A tool's output as text: a string, or text blocks joined by newlines with an "[image]" line per image. */
const outputOf = (output: unknown): string =>
  typeof output === "string" ? output : Array.isArray(output) ? output.map((b) => (b?.type === "text" ? String(b.text) : "[image]")).join("\n") : "";

/**
 * A long code block stays live until its fence closes, but only the bottom of the live region is on
 * screen: draw its opening line and the last `height` lines, not hundreds of rows each frame. The
 * whole block is rendered once, when it is committed.
 */
function tail(text: string, height: number): string {
  if (!Number.isFinite(height)) return text;
  const lines = text.split("\n");
  let open = -1;
  for (let i = 0; i < lines.length; i++) if (/^\s*(```|~~~)/.test(lines[i])) open = open < 0 ? i : -1;
  if (open < 0 || lines.length - open <= 2 * height) return text;
  return [...lines.slice(0, open + 1), ...lines.slice(-height)].join("\n");
}

/**
 * How thinking shows while it happens:
 * - full: it streams into the transcript and stays there, line by line, like the answer (muted italic).
 * - brief: the latest few lines under `∴ Thinking`, then one `∴ Thought for 9s` line; Ctrl+O shows it all.
 * - hide: only `∴ Thinking` and the one line after; Ctrl+O shows it all.
 */
export type ThinkingView = "full" | "brief" | "hide";
export const THINKING_VIEWS: readonly ThinkingView[] = ["full", "brief", "hide"];

export class Transcript {
  /** Context in use after the last model turn, and tokens used in the session. */
  readonly usage = { context: 0, total: 0 };
  /** Tool cards: their first lines with Ctrl+O for the rest, or all of the output (`/view`). */
  toolView: "brief" | "full" = "brief";
  /** How thinking shows while it happens (`/view`, PURE_THINKING). */
  thinkingView: ThinkingView = "full";
  /** The next task's message is queued ones sent together: it carries the `queued` tag. */
  queuedNext = false;
  /** Streamed text shown so far (uncommitted), and what is still to be revealed. */
  private text = "";
  private readonly reveal: Reveal | null;
  private ticked = -1;
  /** What the model is doing (tool cards and approvals aside), since when; and the run's output tokens. */
  private stage: { kind: "sending" | "writing"; since: number } = { kind: "sending", since: 0 };
  private out = { real: 0, estimate: 0 };
  /**
   * Thinking in progress: all of it (for the collapsed block), the part revealed so far, how much of that is in
   * the transcript already (full view: whole lines go there as they finish), and whether its heading is.
   */
  private thinking: { start: number; text: string; shown: string; done: number; headed: boolean } | null = null;
  /** Thinking arrives in bursts too (a few words every ~200 ms from some gateways): it is revealed like text. */
  private readonly thought: Reveal | null;
  private cards: Card[] = [];
  /**
   * Everything committed, in order: the rows as printed and, for a block printed folded (a tool card's first
   * lines, a thinking line), how to draw it unfolded. Ctrl+O shows it all unfolded (see expanded()).
   */
  private past: { rows: string[]; full?: () => string[] }[] = [];
  /** Whether anything was printed folded: Ctrl+O has something to unfold. */
  folded = false;

  /** How many blocks were printed: the expanded view draws again when it changes. */
  get printed(): number {
    return this.past.length;
  }
  private turn = { start: -1, files: new Set<string>(), commands: 0 };
  private readonly root: string;
  private readonly now: () => number;

  constructor(private readonly o: TranscriptOptions) {
    this.root = o.root ?? "agent";
    this.now = o.now ?? Date.now;
    this.reveal = o.smooth ? new Reveal() : null;
    this.thought = o.smooth ? new Reveal() : null;
  }

  /** True while streamed text or thinking waits to be revealed: frames should keep coming. */
  get revealing(): boolean {
    return !!(this.reveal?.pending || this.thought?.pending);
  }

  /** One frame: reveal the next part of the streamed text, and commit the paragraphs it finishes. Returns what it revealed. */
  tick(now = this.now()): number {
    const dt = this.ticked < 0 ? 16 : now - this.ticked;
    this.ticked = now;
    if (this.thinking && this.thought?.pending) (this.thinking.shown += this.thought.take(dt)), this.commitThinking();
    if (!this.reveal?.pending) return 0;
    const more = this.reveal.take(dt);
    this.text += more;
    this.commitParagraphs();
    return more.length;
  }

  /**
   * The status verb: `Waiting for approval`, `Running <tool>`, `Thinking`, `Writing`, or `Sending`
   * (a request is out and nothing came back yet), and since when.
   */
  phase(): { verb: string; since: number; waiting?: boolean } {
    const waiting = this.cards.find((c) => c.state === "waiting");
    if (waiting) return { verb: "Waiting for approval", since: waiting.start, waiting: true };
    const running = this.cards.find((c) => c.state === "running");
    if (running) return { verb: `Running ${running.name}`, since: running.start };
    if (this.thinking) return { verb: "Thinking", since: this.thinking.start };
    if (this.text || this.reveal?.pending || this.stage.kind === "writing") return { verb: "Writing", since: this.stage.since };
    return { verb: "Sending", since: this.stage.since };
  }

  /** Output tokens of the run: the real count of finished model turns, plus an estimate of the one streaming. */
  get outputTokens(): number {
    return this.out.real + Math.round(this.out.estimate);
  }

  private streamed(time: number, delta: string, writing: boolean): void {
    if (writing && this.stage.kind !== "writing") this.stage = { kind: "writing", since: time };
    // About 4 characters a token in English and code, a little under one a character in CJK.
    for (const ch of delta) this.out.estimate += ch.charCodeAt(0) < 0x80 ? 0.25 : 0.8;
  }

  /** The change an edit or write makes, read from the file before it runs; undefined for any other call. For its card and its approval prompt. */
  hunksOf(name: string, input: unknown) {
    const path = (input as { path?: unknown } | null)?.path;
    if ((name !== "edit" && name !== "write") || typeof path !== "string" || !this.o.read) return undefined;
    return editHunks(name, input, this.o.read(path));
  }

  /** True while text, thinking or a tool card is still in progress. */
  get active(): boolean {
    return !!(this.text || this.reveal?.pending || this.thinking || this.cards.length);
  }

  /** A reply's first block carries the `●` marker; its later paragraphs hang under it. */
  private speaking = false;

  /** Commit a block: exactly one blank row between blocks, none inside one. */
  private block(rows: string[], full?: () => string[]): void {
    if (!rows.length) return;
    this.commit(["", ...rows], full && (() => ["", ...full()]));
  }

  private commit(rows: string[], full?: () => string[]): void {
    this.past.push(full ? { rows, full } : { rows });
    if (full) this.folded = true;
    this.o.commit(rows);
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

  /**
   * Rows about something beside the task (a worker's or a command's end): not in the middle of an answer, or of thinking that is
   * shown in full, but once that is whole. `rows` is asked then, for the width of that time.
   */
  aside(rows: () => string[]): void {
    if (this.answering || this.thinking?.headed) this.asides.push(rows);
    else this.print(rows());
  }

  /** The model writes an answer now, and what waits for its end. */
  private answering = false;
  private asides: (() => string[])[] = [];

  /** The answer is whole, or nothing more of it will come: print what waited for that. */
  answered(): void {
    this.answering = false;
    for (const rows of this.asides.splice(0)) this.print(rows());
  }

  push({ agent, time, event: e }: AgentEnvelope): void {
    if (agent !== this.root) return;
    switch (e.type) {
      case "user":
        if (!e.steer)
          (this.turn = { start: time, files: new Set(), commands: 0 }),
            (this.out = { real: 0, estimate: 0 }),
            (this.stage = { kind: "sending", since: time });
        this.flushText();
        this.user(textOf(e.content), e.steer ? "steer" : this.queuedNext ? "queued" : undefined);
        if (!e.steer) this.queuedNext = false;
        return;
      case "thinking":
        this.thinking ??= { start: time, text: "", shown: "", done: 0, headed: false };
        this.thinking.text += e.delta;
        if (this.thought) this.thought.push(e.delta);
        else (this.thinking.shown += e.delta), this.commitThinking();
        this.streamed(time, e.delta, false);
        return;
      case "text":
        this.endThinking(time);
        this.streamed(time, e.delta, true);
        this.answering = true;
        if (this.reveal) return this.reveal.push(e.delta);
        this.text += e.delta;
        this.commitParagraphs();
        return;
      case "tool_call":
        this.endThinking(time);
        this.flushText();
        this.speaking = false;
        this.cards.push({ id: e.id, name: e.name, input: e.input, state: "running", start: time, hunks: this.hunksOf(e.name, e.input) });
        return;
      case "tool_output":
        // Only the end shows; keep enough of it for the last lines (a line can be long).
        this.card(e.id, (c) => {
          const live = (c.live ?? "") + String(e.delta ?? "");
          c.live = live.length > LIVE_KEEP ? live.slice(-LIVE_KEEP) : live;
        });
        return;
      case "approval_request":
        // A hook's reason shows in the approval prompt.
        this.card(e.id, (c) => (c.state = "waiting"));
        return;
      case "hook":
        // A refused tool call shows on its card; a hook's context goes to the model only.
        if (e.failed) this.note(`Hook ${e.name} failed ${this.o.look.glyphs.separator} ${e.failed}`, "warning");
        else if (e.block && e.event === "UserPromptSubmit")
          this.note(`Hook ${e.name} refused the prompt ${this.o.look.glyphs.separator} ${e.block}`, "warning");
        else if (e.block && e.event === "Stop") this.note(`Hook ${e.name} keeps the task going ${this.o.look.glyphs.separator} ${e.block}`);
        else if (e.name === "repeat-guard" && e.context) this.note("The same call keeps returning the same result · the model was told");
        else if (e.stop) this.note(`Hook ${e.name} stopped the task ${this.o.look.glyphs.separator} ${e.stop}`, "warning");
        return;
      case "approval":
        this.card(e.id, (c) => Object.assign(c, e.allow ? { state: "running", start: time } : { state: "denied", output: e.reason }));
        return;
      case "tool_result":
        this.card(e.id, (c) => {
          if (c.state !== "denied") Object.assign(c, { state: e.isError ? "error" : "ok", output: outputOf(e.output) });
          c.ms = time - c.start;
          if (c.state === "ok" && (c.name === "edit" || c.name === "write")) this.turn.files.add(String((c.input as { path?: string })?.path));
          if (c.name === "shell" && c.state !== "denied") this.turn.commands++;
          this.cards = this.cards.filter((x) => x !== c);
          if (!this.cards.length) this.stage = { kind: "sending", since: time }; // the results go back to the model
          this.commitCard(c);
        });
        return;
      case "partial_response":
        this.endThinking(time);
        this.flushText();
        return;
      case "model_response": {
        this.endThinking(time);
        this.flushText();
        const u = e.message?.usage ?? {};
        const input = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        this.usage.context = input + (u.output_tokens ?? 0);
        this.usage.total += input + (u.output_tokens ?? 0);
        this.out = { real: this.out.real + (u.output_tokens ?? 0), estimate: 0 };
        return;
      }
      case "retry": {
        this.thought?.flush();
        this.thinking = null;
        this.reveal?.flush();
        this.text = "";
        this.answered();
        this.speaking = false;
        this.out.estimate = 0;
        this.stage = { kind: "sending", since: time };
        // Providers word their own ("retrying (2/4) after 503 busy"): capitalised, not prefixed a second time.
        const reason = String(e.reason).split("\n")[0];
        this.note(/^retrying\b/i.test(reason) ? reason[0].toUpperCase() + reason.slice(1) : `Retrying ${this.o.look.glyphs.separator} ${reason}`);
        return;
      }
      case "fallback":
        this.note(`${e.from} declined; continued on ${e.to}`);
        return;
      case "compaction_start":
        this.flushText();
        this.stage = { kind: "sending", since: time };
        this.note(`Compacting the conversation ${this.o.look.glyphs.separator} about ${kilo(e.tokens)} tokens`);
        return;
      case "compaction":
        if (e.ok) this.divider(`compacted ${this.o.look.glyphs.separator} ${kilo(e.tokensBefore)} → ${kilo(e.tokensAfter)} tokens`);
        else this.note(`Compaction failed ${this.o.look.glyphs.separator} ${String(e.error)}`, "warning");
        return;
      case "compaction_paused":
        this.note(
          e.reason === "refill"
            ? "Automatic compaction is off for this task: the conversation refilled right after each one"
            : "Automatic compaction is off after three failures; /compact tries again",
          "warning",
        );
        return;
      case "done":
        this.flush();
        this.speaking = false;
        if (e.stopReason === "interrupted") this.block(interruptNotice(this.o.look));
        else if (STOPPED[e.stopReason]) this.note(`Stopped: ${STOPPED[e.stopReason]}`, "warning");
        this.block(
          turnFooter(
            { ms: this.turn.start < 0 ? 0 : time - this.turn.start, files: this.turn.files.size, commands: this.turn.commands },
            this.o.look,
            this.o.width(),
          ),
        );
        return;
    }
  }

  /** Commit whatever is still in progress (end of a run, or an error). */
  flush(): void {
    this.endThinking(this.now());
    this.flushText();
    for (const c of this.cards.splice(0))
      this.commitCard({ ...c, state: c.state === "denied" ? "denied" : "error", output: c.output ?? "Cancelled" });
  }

  /** An error the run ended with. */
  error(message: string): void {
    this.flush();
    this.block(errorBlock(message, this.o.width(), this.o.look));
  }

  /** Everything printed so far, with every folded tool output and thinking block unfolded (Ctrl+O's view). */
  expanded(): string[] {
    return this.past.flatMap((e) => (e.full ? e.full() : e.rows)).slice(1);
  }

  /** Rows still in progress, for the live region. */
  live(width: number, frame: number, height = Infinity): string[] {
    const { theme: t, glyphs: g } = this.o.look;
    const rows: string[] = [];
    const th = this.thinking;
    if (th) {
      const view = this.thinkingView;
      if (!(view === "full" && th.headed)) rows.push("", t.fg("muted", t.italic(`${g.thinking} Thinking`)));
      // full: the line being written (the finished ones are in the transcript); brief: the latest rows, a third of
      // the window at most, so the answer and the tool cards stay in view.
      const n =
        view === "full"
          ? Number.isFinite(height)
            ? Math.max(3, height - 4)
            : Infinity
          : Math.max(3, Math.min(8, Number.isFinite(height) ? Math.floor(height / 3) : 6));
      const text = view === "full" ? th.shown.slice(th.done) : th.shown.slice(-width * n * 2);
      if (view !== "hide")
        rows.push(
          ...thinkingRows(text.replace(/^\n+/, ""), width, this.o.look)
            .filter((r, i, a) => r || (i > 0 && i < a.length - 1))
            .slice(-n),
        );
    }
    if (this.text.trim())
      rows.push("", ...assistantText(tail(this.text.trimEnd(), height), width, this.o.look, this.o.render ?? plainText, !this.speaking));
    for (const c of this.cards)
      rows.push("", ...toolCard({ ...c, ms: this.now() - c.start }, width, this.o.look, { frame, shell: this.o.shell, paintVerb: this.o.paint }));
    return rows;
  }

  private card(id: string, f: (c: Card) => void): void {
    const c = this.cards.find((x) => x.id === id);
    if (c) f(c);
  }

  private commitCard(c: Card): void {
    const w = this.o.width();
    const full = toolCard(c, w, this.o.look, { expanded: true, shell: this.o.shell });
    const rows = this.toolView === "full" ? full : toolCard(c, w, this.o.look, { shell: this.o.shell });
    this.block(rows, full.length > rows.length ? () => toolCard(c, this.o.width(), this.o.look, { expanded: true, shell: this.o.shell }) : undefined);
  }

  /** A rule across the transcript with a label in it: where the conversation before was compacted. */
  private divider(label: string): void {
    const { theme: t, glyphs: g } = this.o.look;
    const rest = Math.max(4, this.o.width() - 2 - 4 - 2 - stringWidth(label) - 1);
    this.commit(["", `  ${t.fg("rule", g.horizontal.repeat(4))} ${t.fg("muted", label)} ${t.fg("rule", g.horizontal.repeat(rest))}`]);
  }

  /** A line of pure's own. Text from elsewhere in it, such as a hook's, is made safe, and its further lines stand under the first. */
  private note(text: string, tone: "muted" | "warning" = "muted"): void {
    const { theme: t, glyphs: g } = this.o.look;
    const rows = safe(text.trim())
      .split("\n")
      .flatMap((l) => wordWrap(l, Math.max(20, this.o.width() - 6)));
    this.commit(rows.map((row, i) => `  ${i ? " ".repeat(stringWidth(g.result)) : t.fg("muted", g.result)}  ${t.fg(tone, row)}`));
  }

  /** Full view: put the finished lines of thinking in the transcript, under one `∴ Thinking` heading. */
  private commitThinking(all = false): void {
    const th = this.thinking;
    if (!th || this.thinkingView !== "full") return;
    const end = all ? th.shown.length : th.shown.lastIndexOf("\n") + 1;
    const text = th.shown.slice(th.done, end);
    if (end <= th.done || !text.trim()) return;
    th.done = end;
    const { theme: t, glyphs: g } = this.o.look;
    const rows = thinkingRows(text.replace(/^\n+/, "").replace(/\s+$/, ""), this.o.width(), this.o.look);
    // A blank line between paragraphs: the one the model wrote, also when it falls exactly between two commits.
    const gap = th.headed && (/^\n/.test(text) || /\n[ \t]*\n\s*$/.test(th.shown.slice(0, th.done - text.length))) ? [""] : [];
    if (!th.headed) this.block([t.fg("muted", t.italic(`${g.thinking} Thinking`)), ...rows]);
    else this.commit([...gap, ...rows]);
    th.headed = true;
  }

  private endThinking(time: number): void {
    const th = this.thinking;
    if (!th) return;
    if (this.thought?.pending) th.shown += this.thought.flush();
    this.commitThinking(true);
    this.thinking = null;
    const { start, text } = th;
    // Full view: it is all above already; the other views fold it into one line that Ctrl+O opens.
    if (th.headed) {
      if (!this.answering) this.answered();
      return;
    }
    const full = text.trim() ? () => thinkingBlock(time - start, text, this.o.width(), this.o.look, true) : undefined;
    this.block(thinkingBlock(time - start, text, this.o.width(), this.o.look), full);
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
    if (this.reveal?.pending) this.text += this.reveal.flush();
    if (this.text.trim()) this.commitText(this.text);
    this.text = "";
    this.answered();
  }

  private commitText(text: string): void {
    this.block(assistantText(text.replace(/^\n+|\s+$/g, ""), this.o.width(), this.o.look, this.o.render ?? plainText, !this.speaking));
    this.speaking = true;
  }
}

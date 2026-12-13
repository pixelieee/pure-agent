// The /btw panel: a side question's answer in the input's place, streamed as it comes, never in the transcript.
// Esc, enter or space close it (esc while answering also cancels the request); ↑↓ and page keys scroll.
import { markdown, truncate, type InputEvent, type Look } from "@pure-agent/tui";
import { triedTools } from "../../commands/btw.js";

export interface SideAnswer {
  text: string;
  tools: string[];
}

export class BtwPanel {
  private text = "";
  private tools: string[] = [];
  private error = "";
  private done = false;
  private top = 0;
  private readonly abort = new AbortController();

  constructor(
    private readonly look: Look,
    readonly question: string,
    /** The most rows the panel may take. */
    private readonly maxRows: () => number,
    private readonly redraw: () => void,
    private readonly close: () => void,
  ) {}

  /** Ask: stream the answer in. */
  ask(aside: (question: string, opts: { signal: AbortSignal; onText: (t: string) => void }) => Promise<SideAnswer>): this {
    aside(this.question, { signal: this.abort.signal, onText: (t) => ((this.text += t), this.redraw()) }).then(
      (r) => this.finish(r),
      (err) => this.finish(undefined, err instanceof Error ? err.message : String(err)),
    );
    return this;
  }

  /** Show an answer already given (a bare /btw). */
  show(r: SideAnswer): this {
    this.finish(r);
    return this;
  }

  private finish(r?: SideAnswer, error = ""): void {
    if (this.abort.signal.aborted) return;
    if (r) [this.text, this.tools] = [r.text, r.tools];
    [this.error, this.done] = [error, true];
    this.redraw();
  }

  /** Closed some other way (ctrl+c): stop the request. */
  cancel(): void {
    this.abort.abort();
  }

  handle(e: InputEvent): void {
    if (e.kind !== "key") return;
    const page = Math.max(1, this.bodyRows() - 1);
    if (e.name === "escape" || ((e.name === "enter" || e.name === "space") && this.done)) {
      this.cancel();
      return this.close();
    }
    if (e.name === "up") this.top--;
    else if (e.name === "down") this.top++;
    else if (e.name === "pageup") this.top -= page;
    else if (e.name === "pagedown") this.top += page;
    else return;
    this.redraw();
  }

  private bodyRows(): number {
    return Math.max(1, this.maxRows() - 2);
  }

  render(width: number): { lines: string[] } {
    const { theme: t, glyphs: g } = this.look;
    const w = Math.max(10, width - 2);
    const head = truncate(` ${t.fg("accent", "btw")} ${t.fg("muted", g.separator)} ${this.question.replace(/\s+/g, " ")}`, width, g.ellipsis);
    let body = this.text.trim() ? markdown(this.text.trim(), w, this.look).map((l) => ` ${l}`) : [];
    if (!this.done && !body.length) body = [` ${t.fg("muted", "answering…")}`];
    const tried = this.done ? triedTools(this.tools) : "";
    if (tried) body.push(` ${t.fg("muted", tried)}`);
    if (this.error) body.push(` ${t.fg("warning", this.error)}`);
    if (this.done && !this.error && !body.length) body = [` ${t.fg("muted", "(no answer)")}`];
    const rows = this.bodyRows();
    this.top = Math.max(0, Math.min(this.top, body.length - rows));
    const shown = body.slice(this.top, this.top + rows);
    const scroll = body.length > rows ? ` · ↑↓ scroll ${this.top + shown.length}/${body.length}` : "";
    const keys = (this.done ? "esc close" : "esc cancel") + scroll.replace(" · ", ` ${g.separator} `);
    return { lines: [head, ...shown, t.fg("muted", ` ${keys}`)] };
  }
}

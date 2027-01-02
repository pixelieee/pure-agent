// Transcript blocks: the user band, assistant prose, the thinking line, tool cards, the interrupt
// notice and the turn footer. Each takes the drawable width (terminal columns − 1, since the last
// column is never written) and returns finished rows; nothing here writes to the terminal.
import { diffHunks, diffView, hunksFromLines, type DiffRow } from "./diff.js";
import type { Glyphs } from "./glyphs.js";
import { highlight } from "./highlight.js";
import { fit, wrap } from "./layout.js";
import type { Theme } from "./theme.js";
import { clusterWidth, graphemes, kinsoku, stripAnsi, stringWidth, truncate } from "./width.js";

/** The theme and glyph tier every block is drawn with. */
export interface Look {
  theme: Theme;
  glyphs: Glyphs;
}

/**
 * Model or tool text made safe for the terminal: C0/C1 controls and invisible format characters
 * (bidi overrides, zero-width spaces, fillers) are shown as visible escapes, CRLF becomes LF and tabs become
 * spaces, so no text can move the cursor, retitle the window or hide a word.
 */
export function safe(s: string): string {
  return s
    .replace(/\r\n/g, "\n")
    .replace(/\t/g, "    ")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029\u2800]|(?![\ufe00-\ufe0f])\p{Default_Ignorable_Code_Point}/gu, (ch) => {
      const code = ch.codePointAt(0)!;
      if (code < 0x20) return "^" + String.fromCharCode(code + 64);
      if (code === 0x7f) return "^?";
      if (code > 0xffff) return `\\u{${code.toString(16)}}`;
      return code <= 0x9f ? `\\x${code.toString(16)}` : `\\u${code.toString(16).padStart(4, "0")}`;
    });
}

/** Elapsed time: `0.4s`, `24.5s` (or `12s` without decimals), `1m 13s`, `2h 5m`. */
export function duration(ms: number, decimals = true): string {
  const s = Math.max(0, ms) / 1000;
  if (s < 60) return decimals ? `${s.toFixed(1)}s` : `${Math.floor(s)}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${Math.floor(s % 60)}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

/**
 * Renders assistant markdown into rows of at most `width` cells (the markdown module plugs in here).
 * Prose wraps at `width`; code blocks and tables may run to `full` cells (the whole content column).
 */
export type TextRenderer = (text: string, width: number, look: Look, full?: number) => string[];

/**
 * Word-wrap one line of plain text (no escape sequences) to `width` cells: breaks at spaces, and
 * between any two wide (CJK) characters, but never before a closing mark such as `。` or `）`; a
 * word longer than a row is cut. Leading indentation stays.
 */
export function wordWrap(line: string, width: number): string[] {
  // Pieces: runs of spaces, single wide characters, runs of other characters (words).
  const pieces: string[] = [];
  let kind = "";
  for (const g of graphemes(line)) {
    const k = /^\s+$/.test(g) ? "s" : clusterWidth(g) === 2 ? "w" : "n";
    if (k === kind && k !== "w") pieces[pieces.length - 1] += g;
    else pieces.push(g);
    kind = k;
  }
  const rows: string[] = [];
  let row: string[] = [];
  for (const piece of pieces) {
    const text = row.join("");
    if (stringWidth(text + piece) <= width) row.push(piece);
    else if (/^\s/.test(piece)) rows.push(text), (row = []);
    else {
      const carry = row.splice(kinsoku(row, piece, width)).join("");
      if (row.join("").trim()) rows.push(row.join("").trimEnd());
      const cut = wrap(carry + piece, width);
      row = [cut.pop()!];
      rows.push(...cut);
    }
  }
  rows.push(row.join("").trimEnd());
  return rows;
}

/** Plain text: made safe and word-wrapped, no markup. */
export const plainText: TextRenderer = (text, width) =>
  safe(text)
    .split("\n")
    .flatMap((l) => wordWrap(l, width));

/** Prose never runs wider than this, however wide the terminal. */
export const PROSE_MAX = 100;

/** Every block shares one grid: its marker in column 0, its content from this column on. */
export const GUTTER = 2;
const HANG = " ".repeat(GUTTER);

/**
 * The user's message on a full-width band with a padding row above and below (no band, and so no
 * padding, where the theme has no tint): `❯` in the accent in column 0, the text in the strongest
 * foreground. A steered or queued message carries a muted `steer` / `queued` tag at the right edge.
 */
export function userBlock(text: string, width: number, { theme: t, glyphs: g }: Look, tag?: "steer" | "queued"): string[] {
  const margin = tag ? stringWidth(tag) + 2 : 1;
  const rows = safe(text.trim())
    .split("\n")
    .flatMap((l) => wordWrap(l, Math.max(1, width - GUTTER - margin)));
  const band = (s: string) => t.bg("userBg", fit(s, width));
  const body = rows.map((r, i) => {
    const row = (i ? HANG : `${t.bold(t.fg("accent", g.prompt))} `) + t.fg("strong", r);
    return band(i || !tag || width < margin + GUTTER + 1 ? row : fit(row, width - margin + 1) + t.fg("muted", tag));
  });
  return band("") === fit("", width) ? body : [band(""), ...body, band("")];
}

/**
 * Assistant text in the content column, `●` (in the body colour, unlike the coloured tool bullets) on
 * its first row when `marker` is set: the first block of a reply has it, later paragraphs hang under it.
 */
export function assistantText(text: string, width: number, look: Look, render: TextRenderer = plainText, marker = true): string[] {
  let lead = marker ? look.glyphs.tool + " " : HANG;
  return render(text, Math.max(1, Math.min(width - GUTTER, PROSE_MAX)), look, Math.max(1, width - GUTTER)).map((r) => {
    if (!r) return "";
    const row = lead + r;
    lead = HANG;
    return row;
  });
}

/** `∴ Thought for 6s`; expanded, the thinking text follows in muted italic. */
export function thinkingBlock(ms: number, text: string, width: number, look: Look, expanded = false): string[] {
  const { theme: t, glyphs: g } = look;
  // Some models reason without sharing it (OpenAI sends no summary for short reasoning): say so, not just the time.
  const hidden = text.trim() ? "" : " · not shared by the model";
  const head = t.fg("muted", t.italic(`${g.thinking} Thought for ${duration(ms, ms < 1000)}${hidden}`));
  if (!expanded || hidden) return [head];
  return [head, ...thinkingRows(text.trim(), width, look)];
}

/**
 * Lines of thinking as transcript rows: wrapped to the prose width under the gutter, muted italic. A line that is
 * all bold (`**Checking the tests**`, how OpenAI titles each part of its summaries) is a heading: bold, not italic.
 * Runs of blank lines become one.
 */
export function thinkingRows(text: string, width: number, { theme: t }: Look): string[] {
  const w = Math.max(1, Math.min(width - GUTTER, PROSE_MAX));
  const rows: string[] = [];
  for (const line of safe(text).split("\n")) {
    if (!line.trim()) {
      if (rows.length && rows.at(-1) !== "") rows.push("");
      continue;
    }
    const heading = /^\s*\*\*([^*].*?)\*\*\s*$/.exec(line)?.[1];
    for (const r of wordWrap(heading ?? line.trimEnd(), w)) rows.push(" ".repeat(GUTTER) + t.fg("muted", heading ? t.bold(r) : t.italic(r)));
  }
  return rows;
}

export type ToolState = "waiting" | "running" | "ok" | "error" | "denied";

export interface ToolCardData {
  name: string;
  input: unknown;
  state: ToolState;
  /** The tool's result, its error, or why it was denied. */
  output?: string;
  /** How long it ran, once finished. */
  ms?: number;
  /** For edit and write: the change as hunks numbered by the file's real lines (see editHunks). */
  hunks?: DiffRow[][];
  /** While it runs: the output so far (a shell command's stdout and stderr as they come). */
  live?: string;
}

/** A line rewritten with carriage returns (a progress bar), as it ends. */
const ending = (line: string): string => {
  const parts = line.split("\r").filter((part) => part !== "");
  return parts[parts.length - 1] ?? "";
};

/** Rows of live output a running card shows: its last ones. */
export const LIVE_ROWS = 5;

/**
 * The last `n` lines of output as a terminal would leave them: escape sequences dropped, and a line rewritten
 * with carriage returns (a progress bar) shown as it ends. Also how many lines came before them.
 */
export function liveTail(text: string, n = LIVE_ROWS): { earlier: number; lines: string[] } {
  const all = stripAnsi(text).replace(/\r\n/g, "\n").split("\n").map(ending);
  while (all.length && all[all.length - 1]?.trim() === "") all.pop();
  return { earlier: Math.max(0, all.length - n), lines: all.slice(-n) };
}

const str = (o: Record<string, unknown>, k: string) => (typeof o[k] === "string" ? (o[k] as string) : "");
const oneLine = (s: string) => safe(s).replace(/\s+/g, " ").trim();
const extension = (path: string) => /\.([\w]+)$/.exec(path)?.[1];
const lines = (s: string) => (s ? s.replace(/\r?\n$/, "").split(/\r?\n/) : []);

type DiffLine = { op: " " | "+" | "-"; text: string };

/** Line diff of two texts (LCS; above 40k line pairs, everything old removed and everything new added). */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = lines(before);
  const b = lines(after);
  if (a.length * b.length > 40_000) return [...a.map((text) => ({ op: "-" as const, text })), ...b.map((text) => ({ op: "+" as const, text }))];
  const lcs = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) out.push({ op: " ", text: a[i++] }), j++;
    else if (i < a.length && (j === b.length || lcs[i + 1][j] >= lcs[i][j + 1])) out.push({ op: "-", text: a[i++] });
    else out.push({ op: "+", text: b[j++] });
  }
  return out;
}

type Span = { at: number; end: number; text: string };

/** Where each occurrence of `old` is, left to right, without overlaps. */
function occurrences(file: string, old: string): number[] {
  const found: number[] = [];
  for (let at = file.indexOf(old); old && at >= 0; at = file.indexOf(old, at + old.length)) found.push(at);
  return found;
}

/** Diff touched lines locally, carrying partial lines across replacements that share a line. Spans are sorted and disjoint. */
function* replaceLines(file: string, spans: Span[]): Generator<DiffLine> {
  const gaps = [...spans.map((s, i) => file.slice(i ? spans[i - 1].end : 0, s.at)), file.slice(spans.at(-1)?.end ?? 0)];
  let before = "";
  let after = "";
  for (const [i, gap] of gaps.entries()) {
    const first = gap.indexOf("\n") + 1;
    if (first) {
      const head = gap.slice(0, first);
      yield* lineDiff(before + head, after + head);
      const end = gap.lastIndexOf("\n") + 1;
      for (const text of lines(gap.slice(first, end))) yield { op: " ", text };
      before = after = gap.slice(end);
    } else {
      before += gap;
      after += gap;
    }
    if (i === gaps.length - 1) break;
    const old = file.slice(spans[i].at, spans[i].end);
    const neu = spans[i].text;
    before += old;
    after += neu;
    // Chained multiline matches can share an unfinished line. Flush their complete lines.
    if (i + 2 < gaps.length && !gaps[i + 1].includes("\n") && old.includes("\n") && neu.includes("\n")) {
      const o = before.lastIndexOf("\n") + 1;
      const n = after.lastIndexOf("\n") + 1;
      yield* lineDiff(before.slice(0, o), after.slice(0, n));
      before = before.slice(o);
      after = after.slice(n);
    }
  }
  yield* lineDiff(before, after);
}

/**
 * The change an edit or write call makes, as hunks numbered by the file's lines. `before` is the
 * file before the call; an edit's replacements are found in it and shown with 3 lines of context around.
 * Without the file (or when the text is not found) the hunks are numbered from 1.
 */
export function editHunks(name: string, input: unknown, before?: string): DiffRow[][] {
  const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const nl = (s: string) => s.replace(/\r\n/g, "\n");
  if (name === "write") return diffHunks(nl(before ?? ""), nl(str(o, "content")));
  const file = nl(before ?? "");
  const edits = (Array.isArray(o.edits) ? (o.edits as unknown[]) : [o]) // older calls carry one flat replacement
    .map((e) => {
      const r = (e && typeof e === "object" ? e : {}) as Record<string, unknown>;
      return { old: nl(str(r, "old_text")), neu: nl(str(r, "new_text")), all: r.replace_all === true };
    });
  if (!edits.length) return [];
  if (edits.length > 1) {
    // Several replacements: each found in the file as it was, then shown together.
    const spans = edits.flatMap(({ old, neu, all }) =>
      (all ? occurrences(file, old) : occurrences(file, old).slice(0, 1)).map((at) => ({ at, end: at + old.length, text: neu })),
    );
    spans.sort((a, b) => a.at - b.at);
    const found = edits.every(({ old }) => occurrences(file, old).length) && spans.every((sp, i) => !i || sp.at >= spans[i - 1].end);
    if (found) return hunksFromLines(replaceLines(file, spans));
    return edits.flatMap(({ old, neu }) => diffHunks(old, neu));
  }
  const { old, neu, all } = edits[0];
  if (all && old === neu) return [];
  const at = old ? file.indexOf(old) : -1;
  if (at < 0) return diffHunks(old, neu);
  if (all)
    return hunksFromLines(
      replaceLines(
        file,
        occurrences(file, old).map((at) => ({ at, end: at + old.length, text: neu })),
      ),
    );
  const start = file.lastIndexOf("\n", at - 1) + 1;
  const stop = file.indexOf("\n", at + old.length);
  const end = stop < 0 ? file.length : stop;
  const head = file.slice(0, start).split("\n").slice(0, -1).slice(-3);
  const tail =
    end < file.length
      ? file
          .slice(end + 1)
          .replace(/\n$/, "")
          .split("\n")
          .slice(0, 3)
      : [];
  const region = file.slice(start, end);
  const changed = file.slice(start, at) + neu + file.slice(at + old.length, end);
  const first = file.slice(0, start).split("\n").length - head.length;
  return diffHunks([...head, region, ...tail].join("\n"), [...head, changed, ...tail].join("\n"), 3, first, first);
}

/** What a card says about a call: verb, target, detail rows (as hunks or as plain text) and a note. */
function describe(card: ToolCardData): { verb: string; target: string; diff?: DiffRow[][]; detail: string[]; note: string } {
  const o = (card.input && typeof card.input === "object" ? card.input : {}) as Record<string, unknown>;
  const out = card.output ?? "";
  const done = card.state === "ok";
  switch (card.name) {
    case "edit":
    case "write": {
      const diff = card.hunks ?? editHunks(card.name, card.input);
      const n = (op: string) => diff.flat().filter((d) => d.op === op).length;
      return {
        verb: card.name === "edit" ? "Edit" : "Write",
        target: str(o, "path"),
        diff,
        detail: [],
        note: card.name === "write" && !n("-") ? `+${n("+")}` : `+${n("+")} −${n("-")}`,
      };
    }
    case "shell": {
      const exit = /^Exit code: (\S+)(.*)/.exec(out);
      const body = lines(out.replace(/^Exit code:.*\n*/, "").replace(/^(stdout|stderr):\n/gm, ""));
      const note = exit && exit[1] !== "0" ? `exit ${exit[1]}${exit[2]}` : "";
      return { verb: "Run", target: str(o, "command"), detail: done ? body : [], note };
    }
    case "read": {
      const n = lines(out).filter((l) => /^\s*\d+\t/.test(l)).length;
      return { verb: "Read", target: str(o, "path"), detail: [], note: done ? `${n} line${n === 1 ? "" : "s"}` : "" };
    }
    case "ls":
      return { verb: "List", target: str(o, "path") || ".", detail: [], note: done ? `${lines(out).length} entries` : "" };
    case "glob":
    case "grep": {
      const n = lines(out).length;
      return { verb: "Search", target: str(o, "pattern"), detail: done ? lines(out) : [], note: done ? `${n} result${n === 1 ? "" : "s"}` : "" };
    }
    case "ask_user": {
      // `Ask Which database?`, then the answers without the "The user answered:" line.
      const qs = Array.isArray(o.questions) ? (o.questions as { question?: unknown }[]) : [];
      const first = typeof qs[0]?.question === "string" ? qs[0].question : "";
      const answered = /^The user answered:\n/.test(out);
      return {
        verb: "Ask",
        target: qs.length > 1 ? `${first} (+${qs.length - 1} more)` : first,
        detail: done ? (answered ? lines(out).slice(1) : lines(out)) : [],
        note: "",
      };
    }
    case "remember":
      return { verb: "Suggest to remember", target: "", detail: [], note: "" }; // the app shows the text, with every character in sight
    default: {
      // send and stop, to a swarm's worker; not any tool that has such a field among others.
      const swarm = str(o, "to") && Object.keys(o).every((k) => k === "to" || k === "message") ? ["message", "to"] : [];
      const key = ["command", "path", "pattern", "task", ...swarm, "query"].find((k) => str(o, k));
      // The worker, before its task or the message to it.
      const who = key === "task" ? str(o, "name") : key === "message" ? str(o, "to") : "";
      const target = key ? (who ? `${who}: ` : "") + str(o, key) : JSON.stringify(card.input ?? {});
      return { verb: card.name, target, detail: done ? lines(out) : [], note: "" };
    }
  }
}

export interface ToolCardOptions {
  /** Spinner frame for a running card. */
  frame?: number;
  /** Show every detail row (Ctrl+O). */
  expanded?: boolean;
  /** Detail rows before collapsing (3; diffs 10). */
  max?: number;
  /** Language of shell commands (`sh`, `ps1`), for colouring them. */
  shell?: string;
  /** Paints the verb of a running card (the shimmer). */
  paintVerb?: (verb: string) => string;
}

/**
 * `● Edit hello.txt  +1 −0  0.4s`, the bullet coloured by state (a spinner while running), with
 * detail rows under `⎿`, collapsed to the first few and `… 18 more lines · ctrl+o`.
 */
export function toolCard(card: ToolCardData, width: number, look: Look, opts: ToolCardOptions = {}): string[] {
  const { theme: t, glyphs: g } = look;
  const d = describe(card);
  const bullet =
    card.state === "running"
      ? t.fg("accent", g.spinner[(opts.frame ?? 0) % g.spinner.length])
      : t.fg(({ waiting: "warning", ok: "success", error: "error", denied: "warning" } as const)[card.state], g.tool);
  const meta = [d.note, card.ms !== undefined && card.ms >= 50 && card.state !== "waiting" ? duration(card.ms) : ""].filter(Boolean).join("  ");
  const head = `${bullet} ${t.bold(card.state === "running" && opts.paintVerb ? opts.paintVerb(d.verb) : d.verb)} `;
  // The metadata goes before the target is cut short.
  let right = meta ? "  " + t.fg("muted", meta) : "";
  if (stringWidth(head) + 12 + stringWidth(right) > width) right = "";
  let target = truncate(oneLine(d.target), Math.max(1, width - stringWidth(head) - stringWidth(right)), g.ellipsis);
  if (card.name === "shell" && opts.shell) target = highlight([target], opts.shell, t)[0];
  const rows = [truncate(head + target + right, width, g.ellipsis)];

  /** What stands before the first row of the detail, as wide as the 5 cells before the others: the sign has two cells in ASCII. */
  const lead = `  ${t.fg("muted", g.result)}${" ".repeat(3 - stringWidth(g.result))}`;
  // Detail: errors and denials replace the output; diffs keep their tint.
  let detail: string[];
  if (card.state === "error") detail = lines(safe(card.output ?? "")).map((l) => t.fg("error", l));
  else if (card.state === "denied")
    detail = [t.fg("warning", "Denied") + (card.output ? t.fg("muted", ` ${g.separator} ${oneLine(card.output)}`) : "")];
  else if (d.diff && card.state === "ok") {
    detail = diffView(d.diff, Math.max(1, width - 5), look, { lang: extension(d.target) });
  } else if (card.state === "running" && card.live) {
    // The end of what it printed so far, muted, so a long command shows it is getting somewhere.
    const tail = liveTail(card.live);
    detail = tail.lines.map((l) => t.fg("muted", truncate(safe(l), Math.max(1, width - 5), g.ellipsis)));
    if (tail.earlier) detail.unshift(t.fg("muted", `${g.ellipsis} ${tail.earlier} earlier line${tail.earlier === 1 ? "" : "s"}`));
    return [...rows, ...detail.map((r, i) => (i ? "     " : lead) + r)];
  } else {
    // Output that holds a unified diff (git diff) gets diff colours.
    const diff = d.detail.some((l) => l.startsWith("@@ "));
    const tone = (l: string) => (!diff || /^(\+\+\+|---) /.test(l) ? "muted" : l[0] === "+" ? "diffAdd" : l[0] === "-" ? "diffDel" : "muted");
    // Output is muted, so the reply reads first; only diff lines keep their colours.
    detail = d.detail.map((l) => t.fg(tone(l), truncate(safe(l), Math.max(1, width - 5), g.ellipsis)));
  }

  const max = opts.max ?? (d.diff ? 10 : 3);
  // Hiding one row behind a hint row saves nothing.
  const shown = opts.expanded || detail.length <= max + 1 ? detail : detail.slice(0, max);
  if (shown.length < detail.length) shown.push(t.fg("muted", `${g.ellipsis} ${detail.length - shown.length} more lines ${g.separator} ctrl+o`));
  shown.forEach((r, i) => rows.push((i ? "     " : lead) + truncate(r, Math.max(1, width - 5), g.ellipsis)));
  return rows;
}

/** `⎿ Interrupted · tell pure what to do instead`. */
export function interruptNotice({ theme: t, glyphs: g }: Look): string[] {
  return [`  ${t.fg("muted", g.result)}  ${t.fg("warning", "Interrupted")}${t.fg("muted", ` ${g.separator} tell pure what to do instead`)}`];
}

/** An error the turn ended with, in the error colour. */
export function errorBlock(message: string, width: number, { theme: t, glyphs: g }: Look): string[] {
  return safe(message)
    .split("\n")
    .flatMap((l) => wordWrap(l, Math.max(1, width - 2)))
    .map((r, i) => (i ? "  " : `${t.fg("error", g.tool)} `) + t.fg("error", r));
}

export interface TurnSummary {
  ms: number;
  /** Files written or edited. */
  files: number;
  /** Shell commands run. */
  commands: number;
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/**
 * The rule under a finished turn, across the width: `── 24.5s · 1 file · 2 commands ─────`, the
 * summary muted and the line in the rule colour, so turns separate at a glance. Without a width the
 * rule ends two cells after the summary.
 */
export function turnFooter(s: TurnSummary, { theme: t, glyphs: g }: Look, width?: number): string[] {
  const parts = [duration(s.ms), s.files && count(s.files, "file"), s.commands && count(s.commands, "command")].filter(Boolean);
  let text = ` ${parts.join(` ${g.separator} `)} `;
  if (width) text = truncate(text, Math.max(1, width - 4), g.ellipsis);
  const tail = width ? Math.max(0, width - 2 - stringWidth(text)) : 2;
  return [t.fg("rule", g.horizontal.repeat(2)) + t.fg("muted", text) + t.fg("rule", g.horizontal.repeat(tail))];
}

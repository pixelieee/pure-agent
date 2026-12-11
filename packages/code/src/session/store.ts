// Saved conversations. Each interactive session is a JSON Lines log (the agent's own format) under the
// user's pure directory, one folder per project, with a small sidecar that the resume list reads:
//   ~/.pure/sessions/<project>/<id>.jsonl        the log, rewritten after each task
//   ~/.pure/sessions/<project>/<id>.meta.json    { id, cwd, title, model, created, updated, turns }
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fromJSONL, toJSONL, type LogEvent } from "@pure-agent/core";

export interface SessionMeta {
  id: string;
  cwd: string;
  /** The first prompt, on one line; or the name /rename gave it. */
  title: string;
  /** The title was set by /rename: saving keeps it instead of the first prompt. */
  named?: boolean;
  model: string;
  created: number;
  updated: number;
  /** Tasks run. */
  turns: number;
}

/** The folder for one project: its base name plus a short hash of the full path, so it is readable and unique. */
export function projectDir(home: string, cwd: string): string {
  const abs = path.resolve(cwd);
  const key = process.platform === "win32" ? abs.toLowerCase() : abs;
  const name =
    path
      .basename(abs)
      .replace(/[^\w.-]+/g, "-")
      .slice(0, 40) || "root";
  return path.join(home, "sessions", `${name}-${createHash("sha256").update(key).digest("hex").slice(0, 8)}`);
}

/** A new session id: 8 random hex digits (`3fa91c07`); the sidecar keeps the times. */
export const newId = (): string => randomBytes(4).toString("hex");

const firstPrompt = (log: readonly LogEvent[]): string => {
  const u = log.find((e) => e.type === "user");
  if (u?.type !== "user") return "";
  const c = u.content;
  const text = typeof c === "string" ? c : ((c.find((b) => b.type === "text") as { text?: string } | undefined)?.text ?? "");
  return text.replace(/\s+/g, " ").trim().slice(0, 200);
};

export class SessionStore {
  readonly dir: string;
  constructor(
    readonly home: string,
    readonly cwd: string,
  ) {
    this.dir = projectDir(home, cwd);
  }

  file(id: string): string {
    return path.join(this.dir, `${id}.jsonl`);
  }

  /** Write the log and its sidecar. Files are private to the user (0600 on POSIX). */
  save(id: string, log: readonly LogEvent[], model: string, created: number): void {
    if (!log.length) return;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.file(id), toJSONL(log), { mode: 0o600 });
    const prev = this.meta(id);
    const meta: SessionMeta = {
      id,
      cwd: path.resolve(this.cwd),
      title: prev?.named ? prev.title : firstPrompt(log),
      ...(prev?.named ? { named: true } : {}),
      model,
      created,
      updated: Date.now(),
      turns: log.filter((e) => e.type === "done").length,
    };
    fs.writeFileSync(path.join(this.dir, `${id}.meta.json`), JSON.stringify(meta) + "\n", { mode: 0o600 });
  }

  /** A session's sidecar, if it has been saved. */
  meta(id: string): SessionMeta | undefined {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir, `${id}.meta.json`), "utf8")) as SessionMeta;
    } catch {
      return undefined;
    }
  }

  /** Give a saved session a name, shown in place of its first prompt. False when it has not been saved yet. */
  rename(id: string, title: string): boolean {
    const meta = this.meta(id);
    if (!meta) return false;
    fs.writeFileSync(path.join(this.dir, `${id}.meta.json`), JSON.stringify({ ...meta, title, named: true }) + "\n", { mode: 0o600 });
    return true;
  }

  /** This project's sessions, newest first. */
  list(): SessionMeta[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir).filter((n) => n.endsWith(".meta.json"));
    } catch {
      return [];
    }
    const out: SessionMeta[] = [];
    for (const n of names) {
      try {
        const m = JSON.parse(fs.readFileSync(path.join(this.dir, n), "utf8")) as SessionMeta;
        if (typeof m.id === "string" && fs.existsSync(this.file(m.id))) out.push(m);
      } catch {
        // A damaged sidecar hides that session from the list; its log stays on disk.
      }
    }
    return out.sort((a, b) => b.updated - a.updated);
  }

  /** A session by id, unique id prefix, or 1-based place in `list()`. */
  find(ref: string): SessionMeta | undefined {
    const all = this.list();
    if (/^\d{1,3}$/.test(ref)) return all[Number(ref) - 1];
    const hits = all.filter((m) => m.id.startsWith(ref));
    return hits.length === 1 ? hits[0] : all.find((m) => m.id === ref);
  }

  load(id: string): LogEvent[] {
    return fromJSONL(fs.readFileSync(this.file(id), "utf8"));
  }
}

/**
 * The log as events the transcript draws, for showing a resumed conversation: the last `turns` tasks,
 * with each model turn split back into its text and tool calls.
 */
export function replay(log: readonly LogEvent[], turns = 10): { type: string; [k: string]: unknown }[] {
  const starts = log.flatMap((e, i) => (e.type === "user" && !e.steer ? [i] : []));
  const from = starts.length > turns ? starts[starts.length - turns] : 0;
  const out: { type: string; [k: string]: unknown }[] = [];
  for (const e of log.slice(from)) {
    if (e.type === "model_response") {
      for (const b of e.message.content) {
        if (b.type === "text") out.push({ type: "text", delta: b.text });
        else if (b.type === "tool_use") out.push({ type: "tool_call", id: b.id, name: b.name, input: b.input });
      }
      out.push(e);
    } else if (e.type !== "done") out.push(e);
  }
  return out;
}

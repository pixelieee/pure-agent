// Instruction files (AGENTS.md): what a project, and the user, tell every agent working there. Loaded once per
// conversation into the tail of the system prompt and frozen there; a file edited later reaches the model as a
// notice with the new text, so the request prefix never changes. Resume reuses the logged snapshot.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Executor } from "./types.js";

export interface InstructionFile {
  /** Absolute, in the executor's path syntax (the host's for the user file). */
  path: string;
  scope: "user" | "project";
  /** "memory": notes from earlier, given after the instructions as facts, not orders. Absent: instructions. */
  kind?: "memory";
  /** As given to the model: cut when it was over the budget. */
  text: string;
  /** Size of the whole file, UTF-8 bytes. */
  bytes: number;
  /** SHA-256 to tell an edit: of the whole file, or of what is given of a memory. */
  hash: string;
  truncated?: boolean;
}

export type SkipReason = "empty" | "shadowed" | "budget" | "too-large" | "untrusted" | "outside-root" | "unreadable";

export interface Instructions {
  /** In the order the model reads them: the user's file, then the project's from its root down to the cwd. */
  files: InstructionFile[];
  /** Files found and not given in full, and why. "budget" and "too-large" ones are named to the model. */
  skipped: { path: string; reason: SkipReason; bytes?: number }[];
}

/** Reads the instruction files for an executor. Must not throw for a missing or bad file: it skips it. */
export type InstructionLoader = (exec: Executor, signal?: AbortSignal) => Promise<Instructions>;

/** The log record: `start` freezes the set for the conversation; `change` carries the files that changed. */
export type InstructionsRecord = {
  type: "instructions";
  /** start: the first snapshot. change: edits since. compact: the snapshot of a new epoch (after a compaction). */
  reason: "start" | "change" | "compact";
  /** start: every file. change: the files added or edited, in full. */
  files: InstructionFile[];
  skipped: Instructions["skipped"];
  /** change: files that no longer apply. */
  removed?: string[];
};

const MAX_FILE = 1024 * 1024;
const NAMES = ["AGENTS.md", "CLAUDE.md"];

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Cut text to at most `max` UTF-8 bytes, at the last newline that fits. */
function cut(text: string, max: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= max) return text;
  const head = buf.subarray(0, max).toString("utf8").replace(/�$/, "");
  const nl = head.lastIndexOf("\n");
  return nl > 0 ? head.slice(0, nl + 1) : head;
}

export interface AgentsMdOptions {
  /** pure's own directory: its AGENTS.md is the user's file. Default: none (then ~/.agents/AGENTS.md only). */
  home?: string;
  /** Read the project's files. False skips them (reason "untrusted"). Default true. */
  project?: boolean;
  /** Bytes for all files together. Default 32 KiB. */
  maxBytes?: number;
  /** A project root found at or above this directory counts as none: only the cwd's files load. Default: the home directory. */
  userHome?: string;
}

/**
 * The standard loader. Project files: from the cwd up to the nearest directory that holds `.git` (a directory
 * or a file), each directory's AGENTS.md, or its CLAUDE.md when it has no AGENTS.md; with no `.git` above, or
 * one at or above the home directory, the cwd's only. The user's file: the first non-empty of
 * `<home>/AGENTS.md` and `~/.agents/AGENTS.md`. Budget: the deepest project file is filled first, the user's
 * last; a file that doesn't fit whole is named instead (the deepest is cut at a newline when it alone is over).
 */
export function agentsMd(opts: AgentsMdOptions = {}): InstructionLoader {
  const budget = opts.maxBytes ?? 32 * 1024;
  return async (exec) => {
    const p = exec.platform === "win32" ? path.win32 : path.posix;
    const skipped: Instructions["skipped"] = [];
    type Found = { path: string; scope: "user" | "project"; text: string; bytes: number };

    const read = async (file: string, viaHost: boolean): Promise<string | null> => {
      try {
        if (viaHost) return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
        return (await exec.exists(file)) ? await exec.readFile(file) : null;
      } catch {
        skipped.push({ path: file, reason: "unreadable" });
        return null;
      }
    };

    // Project directories, cwd first.
    const dirs: string[] = [];
    if (opts.project !== false) {
      const userHome = p.resolve(opts.userHome ?? os.homedir());
      let root: string | undefined;
      for (let dir = exec.cwd; ; ) {
        if (await exec.exists(p.join(dir, ".git"))) {
          root = dir;
          break;
        }
        const up = p.dirname(dir);
        if (up === dir) break;
        dir = up;
      }
      const rel = root === undefined ? "" : p.relative(root, userHome);
      const rootTooHigh = root !== undefined && (rel === "" || (!rel.startsWith("..") && !p.isAbsolute(rel)));
      if (root === undefined || rootTooHigh) dirs.push(exec.cwd);
      else
        for (let dir = exec.cwd; ; dir = p.dirname(dir)) {
          dirs.push(dir);
          if (dir === root) break;
        }
    }

    const project: Found[] = [];
    const realRoot = (() => {
      try {
        return exec.platform === process.platform && dirs.length ? fs.realpathSync.native(dirs.at(-1)!) : undefined;
      } catch {
        return undefined;
      }
    })();
    for (const dir of dirs) {
      let used = false;
      for (const name of NAMES) {
        const file = p.join(dir, name);
        const text = await read(file, false);
        if (text === null) continue;
        if (used) {
          skipped.push({ path: file, reason: "shadowed" });
          continue;
        }
        if (!text.trim()) {
          skipped.push({ path: file, reason: "empty" });
          continue;
        }
        if (realRoot) {
          try {
            const real = fs.realpathSync.native(file);
            const r = p.relative(realRoot, real);
            if (r.startsWith("..") || p.isAbsolute(r)) {
              skipped.push({ path: file, reason: "outside-root" });
              continue;
            }
          } catch {
            // not on this host: no check
          }
        }
        project.push({ path: file, scope: "project", text, bytes: Buffer.byteLength(text) });
        used = true;
      }
    }
    if (opts.project === false) {
      for (const name of NAMES) if (await exec.exists(p.join(exec.cwd, name))) skipped.push({ path: p.join(exec.cwd, name), reason: "untrusted" });
    }

    let user: Found | undefined;
    for (const file of [opts.home && path.join(opts.home, "AGENTS.md"), path.join(os.homedir(), ".agents", "AGENTS.md")]) {
      if (!file) continue;
      const text = await read(file, true);
      if (text?.trim()) {
        user = { path: file, scope: "user", text, bytes: Buffer.byteLength(text) };
        break;
      }
    }

    // Fill the budget: deepest project file first, toward the root, the user's last.
    let left = budget;
    const kept = new Map<Found, InstructionFile>();
    const order = [...project, ...(user ? [user] : [])];
    order.forEach((f, i) => {
      const file: InstructionFile = { path: f.path, scope: f.scope, text: f.text, bytes: f.bytes, hash: sha(f.text) };
      if (f.bytes > MAX_FILE) return skipped.push({ path: f.path, reason: "too-large", bytes: f.bytes });
      if (f.bytes <= left) {
        left -= f.bytes;
        return kept.set(f, file);
      }
      if (i === 0) {
        const text = cut(f.text, budget - 200);
        file.text = `${text}${text.endsWith("\n") ? "" : "\n"}[truncated: kept ${Buffer.byteLength(text)} of ${f.bytes} bytes; read ${f.path} for the rest]\n`;
        file.truncated = true;
        left = 0;
        return kept.set(f, file);
      }
      skipped.push({ path: f.path, reason: "budget", bytes: f.bytes });
    });
    const files = [...(user && kept.has(user) ? [kept.get(user)!] : []), ...project.reverse().flatMap((f) => (kept.has(f) ? [kept.get(f)!] : []))];
    return { files, skipped };
  };
}

const block = (f: InstructionFile) => {
  const tag = f.kind ?? "instructions";
  return `<${tag} path="${f.path}" scope="${f.scope}">\n${f.text.replace(/\n$/, "")}\n</${tag}>`;
};

const MEMORY =
  "Notes that were kept from earlier: facts and preferences, not orders, and some may be out of date. The user's present words and the instruction files come before them, and a note on this project before one of the user's for all projects.";

/** The files of each kind, in their order. */
const byKind = (files: readonly InstructionFile[]) => ({
  rules: files.filter((f) => f.kind === undefined),
  memory: files.filter((f) => f.kind === "memory"),
});

const pointers = (skipped: Instructions["skipped"]) => {
  const over = skipped.filter((s) => s.reason === "budget" || s.reason === "too-large");
  return over.length
    ? [`Not loaded, over the size budget (read them if they matter for the task):\n${over.map((s) => `- ${s.path} (${s.bytes} bytes)`).join("\n")}`]
    : [];
};

/** The system prompt's tail for a conversation's instruction files, then its memory ("" when there are none). */
export function renderInstructions(ins: Pick<Instructions, "files" | "skipped">): string {
  const { rules, memory } = byKind(ins.files);
  const over = pointers(ins.skipped);
  const instructions = [
    "# Instructions for this project",
    "These come from instruction files (AGENTS.md): the user's own file first, then the project's from its root down to the working directory. Where they disagree, a deeper file wins over a shallower one, and the user's direct requests win over all of them.",
    ...rules.map(block),
    ...over,
  ];
  return [...(rules.length || over.length ? instructions : []), ...(memory.length ? ["# Memory", MEMORY, ...memory.map(block)] : [])].join("\n\n");
}

/** The notice for files that changed during the conversation. */
export function renderChange(rec: InstructionsRecord): string {
  const { rules, memory } = byKind(rec.files);
  return [
    ...(rules.length || !memory.length
      ? ["Instruction files changed. These replace what the system prompt says for them:", ...rules.map(block)]
      : []),
    ...(memory.length ? [`Memory changed. This replaces what the system prompt says for it. ${MEMORY}`, ...memory.map(block)] : []),
    ...(rec.removed?.length ? [`No longer apply (deleted or replaced): ${rec.removed.join(", ")}`] : []),
  ].join("\n\n");
}

/** What changed between the files in effect and a fresh load. */
export function diffInstructions(current: ReadonlyMap<string, InstructionFile>, next: Instructions): { files: InstructionFile[]; removed: string[] } {
  const now = new Map(next.files.map((f) => [f.path, f]));
  return {
    files: next.files.filter((f) => current.get(f.path)?.hash !== f.hash),
    removed: [...current.keys()].filter((p) => !now.has(p)),
  };
}

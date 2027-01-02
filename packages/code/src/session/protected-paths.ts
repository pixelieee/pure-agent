// Protected paths: a write to a file that can run code or configure an agent later (.git, .pure, other agents'
// config, editor tasks, git-hook managers, .envrc) always asks, even in accept-edits, --allow write, auto and -y;
// only --allow protected and --yolo (or the TUI's yolo mode) let them through.
// Built on a PreToolUse hook that returns `ask`, which goes to a person whatever --allow says, so core is unchanged.
// It is added after the user's hooks, so it sees a path they rewrote. Shell commands are not covered: matching
// command text is unsound, and allowing exec already allows any write (an OS sandbox is the place for that).
// See research/synthesis/protected-paths.md.
import fs from "node:fs";
import path from "node:path";
import type { Hook } from "@pure-agent/core";

/** Directory names protected at any depth. */
const DIRS = [".git", ".pure", ".agents", ".claude", ".codex", ".gemini", ".vscode", ".idea", ".husky"];
/** File names protected at any depth (`.git` too: a worktree's `.git` is a file). */
const FILES = [".git", ".mcp.json", ".pre-commit-config.yaml", "lefthook.yml", "lefthook.yaml", ".lefthook.yml", ".lefthook.yaml", ".envrc"];

export interface ProtectedPathsOptions {
  /** More names, protected as a directory or a file at any depth (the user's `protectedPaths`). */
  extra?: string[];
  /** pure's own directory ($PURE_HOME): protected when it lies inside the working directory, and its memory files always. */
  home?: string;
  /** While this returns true, nothing is protected (--yolo, the TUI's yolo mode). */
  off?: () => boolean;
}

export interface ProtectedMatch {
  /** The path relative to the working directory, with `/`. */
  rel: string;
  /** The protected name it matched. */
  name: string;
}

/** One path segment as Windows reads it: no `:stream` suffix, no trailing dots or spaces; lower case. */
const norm = (s: string) =>
  s
    .replace(/:.*$/, "")
    .replace(/[. ]+$/, "")
    .toLowerCase();

/** The native realpath of the nearest existing ancestor, with the missing tail put back (follows links, 8.3 names). */
function realTail(abs: string): string {
  const rest: string[] = [];
  for (let probe = abs; ; ) {
    try {
      return path.join(fs.realpathSync.native(probe), ...rest);
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return abs;
      rest.unshift(path.basename(probe));
      probe = parent;
    }
  }
}

const inside = (root: string, p: string) => {
  const r = path.relative(root, p);
  return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
};

/** Whether writing `p` (relative to `cwd`) touches a protected path, and which name matched. */
export function matchProtected(cwd: string, p: string, opts: ProtectedPathsOptions = {}): ProtectedMatch | undefined {
  // normalized name → the name as listed
  const dirs = new Map([...DIRS, ...(opts.extra ?? [])].map((n) => [norm(n), n]));
  const files = new Map([...FILES, ...(opts.extra ?? [])].map((n) => [norm(n), n]));
  const abs = path.resolve(cwd, p);
  const resolved = realTail(abs);
  const realCwd = realTail(path.resolve(cwd));
  const rel = path.relative(cwd, abs).split(path.sep).join("/") || ".";
  for (const [root, target] of [
    [path.resolve(cwd), abs],
    [realCwd, resolved],
  ] as const) {
    if (!inside(root, target)) continue;
    const segs = path
      .relative(root, target)
      .split(/[\\/]+/)
      .filter(Boolean);
    for (let i = 0; i < segs.length; i++) {
      const s = norm(segs[i]!);
      const name = i < segs.length - 1 ? dirs.get(s) : (files.get(s) ?? dirs.get(s));
      if (name) return { rel, name };
    }
  }
  if (opts.home) {
    const home = realTail(path.resolve(opts.home));
    const own = path.relative(home, resolved).split(path.sep);
    if (inside(realCwd, home) && inside(home, resolved))
      return { rel, name: path.relative(realCwd, home).split(path.sep).join("/") || "pure's own folder" };
    // pure may run in a folder of its own directory: what is remembered there, or for all projects, is written by the user.
    if (["memory.md", "projects"].includes(norm(own[0]!))) return { rel, name: own[0]! };
  }
  return undefined;
}

const REASON = /^(.+) is a protected path \((.+)\): files here can run code/;

/** Shown to the user with the approval, and logged on the hook record. */
export const protectedReason = (m: ProtectedMatch): string =>
  `${m.rel} is a protected path (${m.name}): files here can run code or change how pure or other tools behave, so writing them always asks.`;

/** For the model when nobody can approve: the reason was a protected path's. Undefined for any other reason. */
export function protectedDenial(reason: string): string | undefined {
  const m = REASON.exec(reason);
  return m
    ? `${m[1]} is a protected path (${m[2]}), and nobody can approve writing it in a non-interactive run, so it was denied. Don't try it another way, such as with the shell; say what change is needed instead (or run again with --allow protected).`
    : undefined;
}

/** The hook: write calls with a `path` on a protected name are sent through approval. */
export function protectedPathsHook(opts: ProtectedPathsOptions = {}): Hook {
  return {
    name: "protected-paths",
    event: "PreToolUse",
    run(input) {
      if (input.tool?.permission !== "write" || opts.off?.()) return;
      const p = (input.call?.input as { path?: unknown } | undefined)?.path;
      if (typeof p !== "string" || !p) return;
      const m = matchProtected(input.cwd, p, opts);
      return m ? { ask: protectedReason(m) } : undefined;
    },
  };
}

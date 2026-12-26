// Which files of the project a hook's command names: the scripts it runs, as far as its text tells. An approval covers
// their content (hooks.ts), so a file too many costs a question and a file too few goes unnoticed: this reads the command
// in every way a shell might, and takes each word that leads to a file.
import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "./mcp.js";

/** What a program adds to a script's name that has none of these. */
const EXTENSIONS = [".js", ".cjs", ".mjs", ".json", ".node", ".ts", ".cts", ".mts", ".sh", ".py", ".rb", ".ps1", ".cmd", ".bat", ".exe", ".com"];
/** Programs that run a directory by a file of a known name in it. */
const RUNS_DIRECTORIES = /(?:^|[^\w.-])(?:node|nodejs|bun|deno|tsx|ts-node|py|python[\d.]*)(?:\.exe)?(?:$|[^\w.-])/i;
const DIRECTORY_FILES = ["package.json", "index", "__main__.py"];
/** The most directories a command's paths are tried from. */
const MAX_BASES = 40;

/** The words of a shell command. Quoted and unquoted parts that touch are one word; `escapes`: a backslash quotes. */
function split(text: string, escapes: boolean): string[] {
  const words: string[] = [];
  let word = "";
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (escapes && ch === "\\" && quote !== "'" && i + 1 < text.length) word += text[++i]!;
    else if (quote) {
      if (ch === quote) quote = "";
      else word += ch;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "$" && text[i + 1] === "{") {
      const end = text.indexOf("}", i);
      word += text.slice(i, end < 0 ? undefined : end + 1);
      i = end < 0 ? text.length : end;
    } else if (/[\s;&|()<>{}`,]/.test(ch)) {
      words.push(word);
      word = "";
    } else word += ch;
  }
  return [...words, word].filter(Boolean);
}

/** Every reading of a command as words, with the commands inside its words (`sh -c "./a.sh && ./b.sh"`). */
function wordsOf(command: string | string[]): Set<string> {
  const words = new Set<string>();
  const queue = Array.isArray(command) ? [...command] : [command];
  for (let text = queue.pop(); text !== undefined; text = queue.pop()) {
    if (words.has(text)) continue;
    words.add(text);
    queue.push(...split(text, false), ...split(text, true));
  }
  return words;
}

const PROJECT = "(?:CLAUDE_PROJECT_DIR|PURE_PROJECT_DIR|PWD|CD)";
const PROJECT_DIR = new RegExp(`\\$(?:env:)?${PROJECT}\\b|\\$\\{(?:env:)?${PROJECT}(?::?[-=?+][^}]*)?\\}|%${PROJECT}%`, "gi");

/**
 * The paths a word may hold: itself, an option's value (`--import=./x.js`, `-r./x.js`), the rest behind a variable, a
 * module's name (`python -m hooks.guard`).
 */
function pathsIn(word: string, projectDir: string): string[] {
  const parts = [word, word.slice(word.indexOf("=") + 1), ...(/^-\w/.test(word) ? [word.slice(2)] : [])];
  return parts.flatMap((part) => {
    const p = part.replace(PROJECT_DIR, () => projectDir).replace(/^@|^file:\/\/(?:\/(?=[A-Za-z]:))?/, "");
    if (!p || p.startsWith("-")) return [];
    const rest = p.replace(/^(?:\$(?:\w+:)?\w+|\$\{[^}]*\}|%\w+%)/, "");
    return [p, ...(/^[\\/]/.test(rest) ? [`.${rest}`] : []), ...(/^\w+(?:\.\w+)+$/.test(p) ? [p.replaceAll(".", "/")] : [])];
  });
}

const within = (root: string, p: string): boolean => {
  const rel = path.relative(root, p);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

/** The real path of what is at `p`, inside `root`, and whether it is a directory. */
function look(p: string, root: string): { real: string; dir: boolean } | undefined {
  try {
    const real = fs.realpathSync.native(p);
    const st = fs.statSync(real);
    return within(root, real) && (st.isFile() || st.isDirectory()) ? { real, dir: st.isDirectory() } : undefined;
  } catch {
    return undefined; // nothing there, or a name no file can have
  }
}

/**
 * Files of the project (of its repository, when it is part of one) that a command names, as absolute paths, sorted. A path
 * is tried from the project, and from each directory that the command names (`cd hooks && ./guard.sh`).
 */
export function scriptsOf(command: string | string[], projectDir: string): string[] {
  const start = look(projectDir, path.parse(path.resolve(projectDir)).root)?.real ?? path.resolve(projectDir);
  const root = repoRoot(start);
  const words = [...new Set([...wordsOf(command)].flatMap((w) => pathsIn(w, start)))];
  const runsDirectories = RUNS_DIRECTORIES.test([command].flat().join(" "));
  const files = new Set<string>();
  const bases = new Set([start, root]);
  /** Take the file at `p`, or the one that a program finds when `p` is given without its extension. */
  const take = (p: string): string | undefined => {
    const found = look(p, root);
    if (found && !found.dir) files.add(found.real);
    if (!found || found.dir)
      for (const ext of EXTENSIONS) {
        const file = look(p + ext, root);
        if (file && !file.dir) files.add(file.real);
      }
    return found?.dir ? found.real : undefined;
  };
  for (const base of bases)
    for (const word of words) {
      const dir = take(path.resolve(base, word));
      if (!dir) continue;
      if (bases.size < MAX_BASES) bases.add(dir);
      if (!runsDirectories) continue;
      for (const name of DIRECTORY_FILES) take(path.join(dir, name));
      const main = mainOf(path.join(dir, "package.json"));
      if (main) take(path.resolve(dir, main));
    }
  return [...files].sort();
}

/** The `main` of a package.json, if there is one. */
function mainOf(file: string): string | undefined {
  try {
    const { main } = JSON.parse(fs.readFileSync(file, "utf8")) as { main?: unknown };
    return typeof main === "string" ? main : undefined;
  } catch {
    return undefined;
  }
}

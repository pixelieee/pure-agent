// Which files of the project a hook's command names: the scripts it runs, as far as its text tells. An approval covers
// their content (hooks.ts), so a file too many costs a question and a file too few goes unnoticed: this reads the command
// in every way a shell might, and takes each word that leads to a file.
import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "../common/repo-root.js";

/** What a program adds to a script's name that has none of these. */
const EXTENSIONS = new Set(".js .cjs .mjs .jsx .json .node .ts .cts .mts .tsx .sh .py .rb .ps1 .psm1 .psd1 .vbs .wsf .cmd .bat .exe .com".split(" "));
/** Programs that run a directory by a file of a known name in it. */
const RUNS_DIRECTORIES = /(?:^|[^\w.-])(?:node|nodejs|bun|deno|tsx|ts-node|py|python[\d.]*)(?:\.exe)?(?:$|[^\w.-])/i;
const DIRECTORY_FILES = ["package.json", "index", "__main__.py", "__init__.py"];
/** The most directories a command's paths are tried from. */
const MAX_BASES = 40;
/** The longest command, in characters, and the most paths that are looked up for one: nobody approved it yet. */
const MAX_COMMAND = 10_000;
const MAX_LOOKUPS = 4_000;
const MAX_PACKAGE_JSON = 1_000_000;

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
/** The working directory as bash and Linux name it too; a hook's is the project. */
const WORKING_DIR = /^(?:~\+|\/proc\/self\/cwd)(?=[\\/]|$)/;
/** `/c/x` for `C:/x`, as Git Bash writes it; Cygwin has `/cygdrive/c/x`. */
const DRIVE = /^(?:\/cygdrive)?\/([A-Za-z])(?=\/)/;
const PROJECT_DIR = new RegExp(`\\$(?:env:)?${PROJECT}\\b|\\$\\{(?:env:)?${PROJECT}(?::?[-=?+][^}]*)?\\}|%${PROJECT}%`, "gi");

/**
 * The paths a word may hold: itself, an option's value (`--import=./x.js`, `-r./x.js`, `-File:./x.ps1`), the rest behind a variable, a
 * module's name (`python -m hooks.guard`).
 */
function pathsIn(word: string, projectDir: string): string[] {
  const value = word.slice(word.indexOf("=") + 1);
  const parts = [word, value, ...value.split(":"), ...(/^-\w/.test(word) ? [word.slice(2)] : [])]; // PATH=./bin:$PATH
  return parts.flatMap((part) => {
    const p = part
      .replace(PROJECT_DIR, () => projectDir)
      .replace(/^@|^file:\/\/(?:\/(?=[A-Za-z]:))?/, "")
      .replace(WORKING_DIR, () => projectDir);
    if (!p || p.startsWith("-")) return [];
    const rest = p.replace(/^(?:\$(?:\w+:)?\w+|\$\{[^}]*\}|%\w+%)/, "");
    const behind = rest !== p || rest.length > 1; // a lone slash, as in split("/"), is not the project
    const drive = process.platform === "win32" && DRIVE.test(p) ? [p.replace(DRIVE, "$1:")] : [];
    return [p, ...drive, ...(behind && /^[\\/]/.test(rest) ? [`.${rest}`] : []), ...(/^\w+(?:\.\w+)+$/.test(p) ? [p.replaceAll(".", "/")] : [])];
  });
}

const within = (root: string, p: string): boolean => {
  const rel = path.relative(root, p);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

/** Whether `p` is on another machine than `root`: Windows signs in there when it is only looked at. */
const elsewhere = (p: string, root: string): boolean => {
  const host = path.parse(p).root;
  return /^[\\/]{2}/.test(host) && host.toLowerCase() !== path.parse(root).root.toLowerCase();
};

/** The real path of what is at `p`, inside `root`, and whether it is a directory. */
function look(p: string, root: string): { real: string; dir: boolean } | undefined {
  if (elsewhere(p, root)) return undefined;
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
 * @throws when the command is too long, or names too much, to check
 */
export function scriptsOf(command: string | string[], projectDir: string): string[] {
  const text = [command].flat().join(" ");
  if (text.length > MAX_COMMAND) throw new Error(`the command is longer than ${MAX_COMMAND} characters`);
  const start = realOf(projectDir);
  const root = repoRoot(start);
  const words = [...new Set([...wordsOf(command)].flatMap((w) => pathsIn(w, start)))];
  const runsDirectories = RUNS_DIRECTORIES.test(text);
  const files = new Set<string>();
  const bases = new Set([start, root]);
  /** The files of a directory by their names without an extension. */
  const listings = new Map<string, Map<string, string[]>>();
  const listing = (dir: string): Map<string, string[]> => {
    let names = listings.get(dir);
    if (!names) {
      listings.set(dir, (names = new Map()));
      for (const name of elsewhere(dir, root) ? [] : namesIn(dir)) {
        const ext = path.extname(name);
        if (!EXTENSIONS.has(ext.toLowerCase())) continue;
        const stem = same(name.slice(0, -ext.length));
        names.set(stem, [...(names.get(stem) ?? []), name]);
      }
    }
    return names;
  };
  let lookups = 0;
  const see = (p: string) => {
    if (++lookups > MAX_LOOKUPS) throw new Error("the command names too much to check");
    return look(p, root);
  };
  /** Take the file at `p`, or the one that a program finds when `p` is given without its extension. */
  const take = (p: string): string | undefined => {
    const found = see(p);
    if (found && !found.dir) files.add(found.real);
    if (!found || found.dir)
      for (const name of listing(path.dirname(p)).get(same(path.basename(p))) ?? []) {
        const file = see(path.join(path.dirname(p), name));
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

/** Where the project really is: a drive of `subst`, a share with a letter or a junction has another root than its files. */
function realOf(dir: string): string {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** A name as file systems compare it that make no difference between capital and small letters. */
const same = (name: string): string => name.normalize("NFC").toLowerCase();

function namesIn(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** The `main` of a package.json, if there is one. */
function mainOf(file: string): string | undefined {
  try {
    if (fs.statSync(file).size > MAX_PACKAGE_JSON) return undefined;
    const { main } = JSON.parse(fs.readFileSync(file, "utf8")) as { main?: unknown };
    return typeof main === "string" ? main : undefined;
  } catch {
    return undefined;
  }
}

// Whether all that a file name pattern (`src/*.ts`) may stand for stays in a folder.
import fs from "node:fs";
import { staysInside } from "./links.js";

const WINDOWS = process.platform === "win32";
/** What makes a part of a path a pattern. */
export const PATTERN = /[*?[]/;
/** Where the certain start of a pattern ends: Windows takes `<`, `>` and `"` for patterns as well. */
const UNCERTAIN = /[*?[<>"]/;
/** Files and folders that are looked at before the answer is no. */
const MOST = 10_000;

/** What the long and the short name (`MYLINK~1`) of a file on Windows have in common: the first two letters, without dots and spaces. */
const common = (name: string): string =>
  name
    .replace(/[. ]/g, "")
    .replace(/[+,;=[\]]/g, "_")
    .slice(0, 2);

/** Whether a file with this name may match a pattern that begins with `start`. More may match than do. */
function mayMatch(name: string, start: string): boolean {
  if (!WINDOWS) return name.toLowerCase().startsWith(start.toLowerCase());
  const own = common(name.toLowerCase());
  // The short name of one with other letters may be any.
  return own.startsWith(common(start.toLowerCase())) || /[^\x21-\x7e]/.test(own);
}

/**
 * Whether each file and folder in `root` that the pattern (relative to it) may stand for stays in `root` (see staysInside).
 * False too when there are too many to look at.
 */
export function patternStays(root: string, pattern: string): boolean {
  let left = MOST;
  const walk = (dir: string, parts: string[]): boolean => {
    const at = parts.findIndex((part) => PATTERN.test(part));
    const folder = [dir, ...(at < 0 ? parts : parts.slice(0, at))].join("/");
    if (!staysInside(root, folder)) return false;
    if (at < 0) return true;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(`${root}/${folder}`, { withFileTypes: true });
    } catch (err) {
      return ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? ""); // nothing there to stand for
    }
    const start = parts[at].slice(0, parts[at].search(UNCERTAIN));
    const below = parts.slice(at + 1);
    return entries
      .filter(({ name }) => mayMatch(name, start))
      .every((entry) => {
        const path = `${folder}/${entry.name}`;
        return left-- > 0 && staysInside(root, path) && (!below.length || entry.isFile() || walk(path, below));
      });
  };
  return walk(".", pattern.split(WINDOWS ? /[\\/]+/ : /\/+/));
}

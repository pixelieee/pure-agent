// Where the links on a path lead, read from their text before anything follows them.
import fs from "node:fs";
import path from "node:path";
import { inside } from "./repo-root.js";

const WINDOWS = process.platform === "win32";
const MAX_LINKS = 40;

/** The status of the thing at `p` itself, of a link too; undefined when there is none. */
const statusOf = (p: string): fs.Stats | undefined => fs.lstatSync(p, { throwIfNoEntry: false });

/** Whether Git Bash may still follow a link for a name that is not there: it also tries `x.exe`, and reads some `x.lnk` as a link. */
const linkBeside = (p: string): boolean => WINDOWS && (statusOf(`${p}.exe`)?.isSymbolicLink() || statusOf(`${p}.lnk`) !== undefined);

/** The name that some programs on Windows open for `part`: without a stream (`a.txt:x`), and without the dots and spaces at its end. */
function shortened(part: string): string {
  const stream = part.indexOf(":");
  let end = stream < 0 ? part.length : stream;
  while (end > 0 && (part[end - 1] === "." || part[end - 1] === " ")) end--;
  return part.slice(0, end);
}

/**
 * Whether `p` (relative to `root`) is a file or folder in `root`, or nothing, with each link on the way in `root` too. A link is read,
 * not followed: one that leads to another machine makes no connection. `root` is a real path, without links. What cannot
 * be looked at, and a device or pipe, counts as outside.
 */
export function staysInside(root: string, p: string): boolean {
  const split = (s: string) => s.split(WINDOWS ? /[\\/]+/ : /\/+/);
  if (path.isAbsolute(p)) return false;
  const parts = split(p);
  let at = root; // a real path, always
  let links = 0;
  try {
    while (parts.length) {
      const part = parts.shift()!;
      if (part === "" || part === ".") continue;
      const next = path.join(at, part);
      if (!inside(root, next)) return false;
      if (part === "..") {
        at = next;
        continue;
      }
      const short = WINDOWS ? shortened(part) : part;
      if (short !== part && (short === "" || statusOf(path.join(at, short)))) return false;
      const status = statusOf(next);
      // Windows goes up from a folder that is not there too, and a name of dots and spaces may go up.
      if (!status) return !linkBeside(next) && parts.every((p) => p === "" || p === "." || (p !== ".." && !(WINDOWS && shortened(p) === "")));
      if (!status.isSymbolicLink()) {
        if (!status.isFile() && !status.isDirectory()) return false;
        at = next;
        continue;
      }
      if (++links > MAX_LINKS) return false;
      const target = fs.readlinkSync(next);
      if (path.isAbsolute(target)) {
        if (/^[\\/]{2}/.test(target) || !inside(root, target)) return false;
        at = root;
        parts.unshift(...split(path.relative(root, target)));
      } else parts.unshift(...split(target));
    }
    return true;
  } catch {
    return false;
  }
}

/** Whether everything that lies directly in the folder `dir` (relative to `root`) stays in `root` too. */
export function contentStaysInside(root: string, dir: string): boolean {
  if (!staysInside(root, dir)) return false;
  try {
    return fs
      .readdirSync(path.join(root, dir), { withFileTypes: true })
      .every((entry) => entry.isFile() || entry.isDirectory() || staysInside(root, path.join(dir, entry.name)));
  } catch {
    return true; // not a folder: a pattern finds nothing in it
  }
}

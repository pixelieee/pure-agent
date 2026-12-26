// Where the links on a path lead, read from their text before anything follows them.
import fs from "node:fs";
import path from "node:path";

const WINDOWS = process.platform === "win32";
const MAX_LINKS = 40;

/** The status of the thing at `p` itself, of a link too; undefined when there is none. */
const statusOf = (p: string): fs.Stats | undefined => fs.lstatSync(p, { throwIfNoEntry: false });

/** Whether Git Bash may still follow a link for a name that is not there: it also tries `x.exe`, and reads some `x.lnk` as a link. */
const linkBeside = (p: string): boolean => WINDOWS && (statusOf(`${p}.exe`)?.isSymbolicLink() || statusOf(`${p}.lnk`) !== undefined);

/**
 * Whether `p` (relative to `root`) is a file or folder in `root`, or nothing, with each link on the way in `root` too. A link is read,
 * not followed: one that leads to another machine makes no connection. `root` is a real path, without links. What cannot
 * be looked at, and a device or pipe, counts as outside.
 */
export function staysInside(root: string, p: string): boolean {
  const split = (s: string) => s.split(WINDOWS ? /[\\/]+/ : /\/+/);
  const isInside = (abs: string): boolean => {
    const rel = path.relative(root, abs);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  };
  if (path.isAbsolute(p)) return false;
  const parts = split(p);
  let at = root; // a real path, always
  let links = 0;
  try {
    while (parts.length) {
      const part = parts.shift()!;
      if (part === "" || part === ".") continue;
      const next = path.join(at, part);
      if (!isInside(next)) return false;
      const status = part === ".." ? undefined : statusOf(next);
      if (part !== ".." && !status) return !linkBeside(next);
      if (!status?.isSymbolicLink()) {
        if (status && !status.isFile() && !status.isDirectory()) return false;
        at = next;
        continue;
      }
      if (++links > MAX_LINKS) return false;
      const target = fs.readlinkSync(next);
      if (path.isAbsolute(target)) {
        if (/^[\\/]{2}/.test(target) || !isInside(target)) return false;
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

// Where the links on a path lead, read from their text before anything follows them.
import fs from "node:fs";
import path from "node:path";
import { inside } from "./repo-root.js";

const WINDOWS = process.platform === "win32";
const MAX_LINKS = 40;

/** The status of the thing at `p` itself, of a link too; undefined when there is none. */
const statusOf = (p: string): fs.Stats | undefined => fs.lstatSync(p, { throwIfNoEntry: false });

/** How the files begin that Git Bash and its kin read as links, while Windows and node see plain files. */
const LINK_STARTS = ["!<symlink>", "IntxLNK\x01"];

/** Whether Git Bash may read the plain file `p` as a link. Throws when its start cannot be read. */
function isLinkFile(p: string): boolean {
  if (!WINDOWS) return false;
  if (/\.lnk$/i.test(p)) return true;
  const start = Buffer.alloc(16);
  const file = fs.openSync(p, "r");
  try {
    const text = start.toString("latin1", 0, fs.readSync(file, start));
    return LINK_STARTS.some((s) => text.startsWith(s));
  } finally {
    fs.closeSync(file);
  }
}

/** Whether Git Bash may still follow a link for a name that is not there: it also tries `x.exe` and `x.lnk`. */
function linkBeside(p: string): boolean {
  if (!WINDOWS) return false;
  if (statusOf(`${p}.lnk`) || statusOf(`${p}.exe.lnk`)) return true;
  const program = statusOf(`${p}.exe`);
  return program !== undefined && (!program.isFile() || isLinkFile(`${p}.exe`));
}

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
        if (!status.isDirectory() && (!status.isFile() || parts.length || isLinkFile(next))) return false;
        at = next;
        continue;
      }
      if (++links > MAX_LINKS) return false;
      const target = fs.readlinkSync(next);
      // A `..` behind a name: Windows takes that name out, other systems go up from where it leads.
      const steps = split(target);
      if (steps.some((step, i) => step === ".." && steps.slice(0, i).some((s) => s !== "" && s !== "." && s !== ".."))) return false;
      if (path.isAbsolute(target)) {
        if (/^[\\/]{2}/.test(target) || !inside(root, target)) return false;
        at = root;
        parts.unshift(...split(path.relative(root, target)));
      } else parts.unshift(...steps);
    }
    return true;
  } catch {
    return false;
  }
}

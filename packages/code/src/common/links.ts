// Where the links on a path lead, read from their text before anything follows them. Not for Windows, where programs read one
// path in several ways.
import fs from "node:fs";
import path from "node:path";
import { inside } from "./repo-root.js";

const MAX_LINKS = 40;

/**
 * Whether `p` (relative to `root`) is a file or folder in `root`, or nothing, with each link on the way in `root` too. A link is read,
 * not followed: one that leads to another machine makes no connection. `root` is a real path, without links. What cannot
 * be looked at, and a device or pipe, counts as outside.
 */
export function staysInside(root: string, p: string): boolean {
  if (path.isAbsolute(p)) return false;
  const parts = p.split("/");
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
      const status = fs.lstatSync(next, { throwIfNoEntry: false });
      if (!status) return !parts.includes("..");
      if (!status.isSymbolicLink()) {
        if (!status.isFile() && !status.isDirectory()) return false;
        at = next;
        continue;
      }
      if (++links > MAX_LINKS) return false;
      const target = fs.readlinkSync(next);
      if (path.isAbsolute(target)) {
        if (!inside(root, target)) return false;
        at = root;
        parts.unshift(...path.relative(root, target).split("/"));
      } else parts.unshift(...target.split("/"));
    }
    return true;
  } catch {
    return false;
  }
}

/** Whether everything directly in the folder `dir` (relative to `root`) whose name begins with `start` stays in `root` too. */
export function contentStaysInside(root: string, dir: string, start = ""): boolean {
  if (!staysInside(root, dir)) return false;
  let names: string[];
  try {
    names = fs.readdirSync(path.join(root, dir));
  } catch (err) {
    return ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? ""); // a pattern finds nothing there
  }
  // Without regard to case, which bash may be told to leave out.
  return names.filter((name) => name.toLowerCase().startsWith(start.toLowerCase())).every((name) => staysInside(root, path.join(dir, name)));
}

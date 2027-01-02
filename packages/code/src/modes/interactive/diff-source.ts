// The file as it is before an edit or a write, for the diff in the transcript and in the approval.
import fs from "node:fs";
import path from "node:path";

const MAX_BYTES = 2_000_000;

/** What `file`, a path from `dir`, has in it; undefined when it is not there, not in `dir`, or too large for a diff. */
export function fileIn(dir: string, file: string): string | undefined {
  try {
    const p = path.resolve(dir, file);
    const rel = path.relative(dir, p);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
    return fs.statSync(p).size < MAX_BYTES ? fs.readFileSync(p, "utf8") : undefined;
  } catch {
    return undefined;
  }
}

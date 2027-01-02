// How a project's folder under ~/.pure is called.
import { createHash } from "node:crypto";
import path from "node:path";

/** The name for the project in `dir`: its base name plus a short hash of the full path, so it is readable and unique. */
export function projectName(dir: string): string {
  const abs = path.resolve(dir);
  const key = process.platform === "win32" ? abs.toLowerCase() : abs;
  const name =
    path
      .basename(abs)
      .replace(/[^\w.-]+/g, "-")
      .slice(0, 40) || "root";
  return `${name}-${createHash("sha256").update(key).digest("hex").slice(0, 8)}`;
}

// The version of this package, read from its package.json, which ships next to dist/.
import fs from "node:fs";

/** The package version, such as `0.1.0`; empty if package.json can't be read. */
export function packageVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version ?? "";
  } catch {
    return "";
  }
}

// PR titles follow Conventional Commits: `type(scope): summary`. The squash commit on main takes the
// PR title, so this keeps the history uniform. Run in CI with TITLE set: node scripts/check-pr-title.mjs
import { pathToFileURL } from "node:url";

export const TYPES = ["feat", "fix", "perf", "refactor", "test", "docs", "ci", "build", "chore", "revert"];
const FORMAT = new RegExp(`^(${TYPES.join("|")})(\\([a-z0-9-]+(,[a-z0-9-]+)*\\))?!?: (.+)$`);

/** null if the title is fine, otherwise what is wrong with it. */
export function checkTitle(title) {
  const t = String(title ?? "");
  if (t !== t.trim()) return "Remove leading or trailing spaces.";
  // GitHub's revert button titles the PR `Revert "<original title>"`; accept it as is.
  if (/^Revert ".+"$/.test(t)) return t.length > 72 + 9 ? `Keep it to 81 characters (now ${t.length}).` : null;
  const m = FORMAT.exec(t);
  if (!m) return `Use "type(scope): summary", with type one of ${TYPES.join(", ")}; for example "fix(core): stop the process tree on timeout".`;
  const summary = m[4];
  // "Starts in lower case" is left to review: a summary may start with a name (TypeScript, Windows).
  if (/[.。]$/.test(summary)) return "Drop the full stop at the end.";
  if (t.length > 72) return `Keep it to 72 characters (now ${t.length}).`;
  return null;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const problem = checkTitle(process.env.TITLE);
  if (problem) {
    console.log(`::error::PR title: ${problem}`);
    process.exit(1);
  }
  console.log("PR title is fine.");
}

// Sizes a pull request by reviewed lines: added + deleted, outside tests, docs, lockfiles and assets.
// Size classes follow gemini-cli's labeler (XS <10, S <50, M <250, L <1000, XL).
// Warns at 400 lines (past what one review session covers well) and fails at 1000 (too large to
// review) unless the PR has the `large-ok` label, which is for imports and generated code only.
import { execFileSync } from "node:child_process";

const WARN = 400;
const FAIL = 1000;
const base = process.env.BASE;
const labels = (process.env.LABELS ?? "").split(",").filter(Boolean);

if (!base) {
  console.error("BASE (the pull request base sha) is not set");
  process.exit(2);
}

const ignored = [/(^|\/)test\//, /\.test\.[cm]?[jt]s$/, /\.md$/, /package-lock\.json$/, /^assets\//, /^docs\//, /(^|\/)cases\//];
// On a pull_request run, HEAD is GitHub's merge of the PR into the base as it is now, so its first
// parent is the current base: diffing against it counts exactly the PR's changes. The event's base
// sha can be older than that (it isn't refreshed when only the base branch moves), and diffing a
// rebased branch against an old base would also count everything merged into the base since.
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const parents = git("rev-list", "--parents", "-n", "1", "HEAD").split(" ").length - 1;
const range = parents === 2 ? ["HEAD^1", "HEAD"] : [`${base}...HEAD`];
const numstat = execFileSync("git", ["diff", "--numstat", ...range], { encoding: "utf8" });

let total = 0;
let files = 0;
for (const line of numstat.split("\n")) {
  const [added, deleted, file] = line.split("\t");
  if (!file || added === "-" || ignored.some((re) => re.test(file))) continue;
  const n = Number(added) + Number(deleted);
  total += n;
  files += 1;
  console.log(`${String(n).padStart(6)}  ${file}`);
}

const size = total < 10 ? "XS" : total < 50 ? "S" : total < 250 ? "M" : total < 1000 ? "L" : "XL";
console.log(`\nsize ${size}: ${total} reviewed lines in ${files} files (warn ${WARN}, fail ${FAIL})`);

if (total >= FAIL && !labels.includes("large-ok")) {
  console.error("Split this pull request, or add the large-ok label if it is an import or generated code.");
  process.exit(1);
}
if (total >= WARN) console.log(`::warning::${total} reviewed lines; consider splitting.`);

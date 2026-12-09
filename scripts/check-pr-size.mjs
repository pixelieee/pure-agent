// Fails a pull request whose reviewed code change is too large to review well.
// Counted: added + deleted lines outside tests, docs, lockfiles and assets.
// The `large-ok` label skips the check (one-off imports, generated code).
import { execFileSync } from "node:child_process";

const LIMIT = 500;
const base = process.env.BASE;
const labels = (process.env.LABELS ?? "").split(",").filter(Boolean);

if (!base) {
  console.error("BASE (the pull request base sha) is not set");
  process.exit(2);
}
if (labels.includes("large-ok")) {
  console.log("large-ok label present; size check skipped");
  process.exit(0);
}

const ignored = [/^test\//, /\.test\.[cm]?[jt]s$/, /\.md$/, /package-lock\.json$/, /^assets\//, /^docs\//, /^cases\//];
const numstat = execFileSync("git", ["diff", "--numstat", `${base}...HEAD`], { encoding: "utf8" });

let total = 0;
const counted = [];
for (const line of numstat.split("\n")) {
  const [added, deleted, file] = line.split("\t");
  if (!file || added === "-" || ignored.some((re) => re.test(file))) continue;
  const n = Number(added) + Number(deleted);
  total += n;
  counted.push(`${String(n).padStart(6)}  ${file}`);
}

console.log(counted.join("\n"));
console.log(`\n${total} reviewed lines changed (limit ${LIMIT})`);
if (total > LIMIT) {
  console.error("Split this pull request, or add the large-ok label if it cannot be split.");
  process.exit(1);
}

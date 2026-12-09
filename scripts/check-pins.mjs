// Every `uses:` in workflows and local actions must name a full commit SHA. Local actions (./…)
// and digest-pinned Docker images are fine. Run: node scripts/check-pins.mjs
import fs from "node:fs";
import path from "node:path";

const files = [];
const walk = (dir) => {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.ya?ml$/.test(e.name)) files.push(p);
  }
};
walk(".github");

// `uses:` in block or flow style, with any spacing and optional quotes.
const USES = /(?:^|[\s{,-])uses\s*:\s*["']?([^\s"'#,}]+)/g;
const bad = [];
for (const file of files) {
  fs.readFileSync(file, "utf8")
    .split(/\r?\n/)
    .forEach((line, i) => {
      if (/^\s*#/.test(line)) return;
      for (const [, ref] of line.matchAll(USES)) {
        const ok = ref.startsWith("./") || /^docker:\/\/[^@]+@sha256:[0-9a-f]{64}$/.test(ref) || /@[0-9a-f]{40}$/.test(ref);
        if (!ok) bad.push(`${file}:${i + 1}: ${ref}`);
      }
    });
}
if (bad.length) {
  console.log(bad.join("\n"));
  console.log("::error::Pin every action to a full commit SHA (or a Docker image to its digest).");
  process.exit(1);
}
console.log(`${files.length} files checked; every action is pinned.`);

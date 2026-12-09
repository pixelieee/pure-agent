// Every `uses:` in workflows and local actions must name a full commit SHA. Local actions (./…)
// and digest-pinned Docker images are fine. Run from the repo root: node scripts/check-pins.mjs
//
// The files are parsed as YAML, so a value on the next line, a quoted key, flow mappings and
// aliases are all seen as the parser sees them, and the word "uses:" inside a run script is not.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isMap, isScalar, isSeq, parseAllDocuments } from "yaml";

const PINNED = [/^\.\//, /^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/, /^[^@\s]+@[0-9a-f]{40}$/];

/** `uses` values in one YAML text that are not pinned. Each entry: { line, value }. */
export function findUnpinned(text) {
  const bad = [];
  const lineOf = (node) => (node?.range ? text.slice(0, node.range[0]).split("\n").length : 0);
  const visit = (node, seen) => {
    if (!node || seen.has(node)) return;
    seen.add(node);
    if (isMap(node)) {
      for (const pair of node.items) {
        const key = isScalar(pair.key) ? pair.key.value : pair.key;
        if (key === "uses") {
          const value = isScalar(pair.value) ? pair.value.value : undefined;
          if (typeof value !== "string" || !PINNED.some((re) => re.test(value)))
            bad.push({ line: lineOf(pair.value ?? pair.key), value: typeof value === "string" ? value : String(value ?? "(empty)") });
        }
        visit(pair.value, seen);
      }
    } else if (isSeq(node)) node.items.forEach((item) => visit(item, seen));
    else if (node.source) visit(node.source, seen); // alias: check what it points to
  };
  for (const doc of parseAllDocuments(text)) {
    if (doc.errors.length) bad.push({ line: doc.errors[0].linePos?.[0]?.line ?? 0, value: `YAML error: ${doc.errors[0].message}` });
    visit(doc.contents, new Set());
  }
  return bad;
}

function yamlFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? yamlFiles(p) : /\.ya?ml$/.test(e.name) ? [p] : [];
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const files = yamlFiles(".github");
  if (files.length === 0) {
    console.log("::error::No workflow files found. Run this from the repository root.");
    process.exit(1);
  }
  const bad = files.flatMap((f) => findUnpinned(fs.readFileSync(f, "utf8")).map((b) => `${f}:${b.line}: ${b.value}`));
  if (bad.length) {
    console.log(bad.join("\n"));
    console.log("::error::Pin every action to a full commit SHA (or a Docker image to its digest).");
    process.exit(1);
  }
  console.log(`${files.length} files checked; every action is pinned.`);
}

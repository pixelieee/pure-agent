// Every `uses:` in workflows and local actions must name a full commit SHA. Local actions (./…)
// and digest-pinned Docker images are fine. Run from the repo root: node scripts/check-pins.mjs
//
// The files are parsed as YAML, so a value on the next line, a quoted key, flow mappings and
// aliases are all seen as the parser sees them, and the word "uses:" inside a run script is not.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isAlias, isMap, isScalar, isSeq, parseAllDocuments } from "yaml";

const PINNED = [/^\.\//, /^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/, /^[^@\s]+@[0-9a-f]{40}$/];

/** `uses` values in one YAML text that are not pinned. Each entry: { line, value }. */
export function findUnpinned(text, locals = []) {
  const bad = [];
  const lineOf = (node) => (node?.range ? text.slice(0, node.range[0]).split("\n").length : 0);
  for (const doc of parseAllDocuments(text)) {
    if (doc.errors.length) bad.push({ line: doc.errors[0].linePos?.[0]?.line ?? 0, value: `YAML error: ${doc.errors[0].message}` });
    // An alias (*name) stands for the node its anchor marks, as a key or as a value.
    const resolve = (node) => (isAlias(node) ? node.resolve(doc) : node);
    const seen = new Set();
    const visit = (node) => {
      node = resolve(node);
      if (!node || seen.has(node)) return;
      seen.add(node);
      if (isMap(node)) {
        for (const pair of node.items) {
          const keyNode = resolve(pair.key);
          const key = isScalar(keyNode) ? keyNode.value : keyNode;
          // Step inputs (`with:`) are the action's own parameters, not action references.
          if (key === "with") continue;
          if (key === "uses") {
            const valueNode = resolve(pair.value);
            const value = isScalar(valueNode) ? valueNode.value : undefined;
            if (typeof value === "string" && value.startsWith("./")) locals.push(value);
            if (typeof value !== "string" || !PINNED.some((re) => re.test(value)))
              bad.push({ line: lineOf(pair.value ?? pair.key), value: typeof value === "string" ? value : String(value ?? "(empty)") });
          }
          visit(pair.value);
        }
      } else if (isSeq(node)) node.items.forEach(visit);
    };
    visit(doc.contents);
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
  // Local actions (uses: ./dir) may live outside .github; check their action.yml too.
  const bad = [];
  for (let i = 0; i < files.length; i++) {
    const locals = [];
    for (const b of findUnpinned(fs.readFileSync(files[i], "utf8"), locals)) bad.push(`${files[i]}:${b.line}: ${b.value}`);
    for (const dir of locals) {
      const action = ["action.yml", "action.yaml"].map((n) => path.join(dir, n)).find((p) => fs.existsSync(p));
      if (action && !files.some((f) => path.resolve(f) === path.resolve(action))) files.push(action);
    }
  }
  if (bad.length) {
    console.log(bad.join("\n"));
    console.log("::error::Pin every action to a full commit SHA (or a Docker image to its digest).");
    process.exit(1);
  }
  console.log(`${files.length} files checked; every action is pinned.`);
}

// Every `uses:` in workflows and local actions must name a full commit SHA, and every Docker
// image must name a digest: `uses: docker://…`, a job's `container:`, `services.*.image`, and a
// Docker action's `runs.image`. Local actions (./…) are fine, but their action.yml is checked too,
// so one that has none fails. Run from the repo root: node scripts/check-pins.mjs
//
// The files are parsed as YAML, so a value on the next line, a quoted key, flow mappings and
// aliases are all seen as the parser sees them, and the word "uses:" inside a run script is not.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isAlias, isMap, isScalar, isSeq, parseAllDocuments } from "yaml";

const PINNED = [/^\.\//, /^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/, /^[^@\s]+@[0-9a-f]{40}$/];
// A tag can be moved like a branch, so an image is pinned only by its digest.
const IMAGE_PINNED = /^(docker:\/\/)?[^@\s]+@sha256:[0-9a-f]{64}$/;

/** `uses` values and Docker images in one YAML text that are not pinned. Each entry: { line, value }. */
export function findUnpinned(text, locals = []) {
  const bad = [];
  const lineOf = (node) => (node?.range ? text.slice(0, node.range[0]).split("\n").length : 0);
  const flag = (pair, value) =>
    bad.push({ line: lineOf(pair.value ?? pair.key), value: typeof value === "string" ? value : String(value ?? "(empty)") });
  for (const doc of parseAllDocuments(text)) {
    if (doc.errors.length) bad.push({ line: doc.errors[0].linePos?.[0]?.line ?? 0, value: `YAML error: ${doc.errors[0].message}` });
    // An alias (*name) stands for the node its anchor marks, as a key or as a value.
    const resolve = (node) => (isAlias(node) ? node.resolve(doc) : node);
    const keyOf = (pair) => {
      const keyNode = resolve(pair.key);
      return isScalar(keyNode) ? keyNode.value : keyNode;
    };
    const scalarOf = (node) => {
      node = resolve(node);
      return isScalar(node) ? node.value : undefined;
    };
    const seen = new Set();
    const visit = (node) => {
      node = resolve(node);
      if (!node || seen.has(node)) return;
      seen.add(node);
      if (isMap(node)) {
        for (const pair of node.items) {
          const key = keyOf(pair);
          // Step inputs (`with:`) are the action's own parameters, not action references.
          if (key === "with") continue;
          if (key === "uses") {
            const value = scalarOf(pair.value);
            if (typeof value === "string" && value.startsWith("./")) locals.push(value);
            if (typeof value !== "string" || !PINNED.some((re) => re.test(value))) flag(pair, value);
          }
          visit(pair.value);
        }
      } else if (isSeq(node)) node.items.forEach(visit);
    };
    visit(doc.contents);

    // Docker images outside `uses`. These keys mean an image only in these places (an `env:` may
    // well have a variable named `image`), so they are looked up by path, not by name anywhere.
    const pairs = (node) => {
      node = resolve(node);
      return isMap(node) ? node.items : [];
    };
    const get = (node, key) => pairs(node).find((pair) => keyOf(pair) === key);
    const checkImage = (pair, { dockerfileOk = false } = {}) => {
      const value = scalarOf(pair.value);
      if (typeof value === "string" && IMAGE_PINNED.test(value)) return;
      // runs.image may instead name a Dockerfile in the action; only docker://… is pulled as is.
      if (dockerfileOk && typeof value === "string" && value !== "" && !/^docker:\/\//i.test(value)) return;
      flag(pair, value);
    };
    for (const job of pairs(get(doc.contents, "jobs")?.value)) {
      // `container:` is an image name, or a mapping with an `image:` key.
      const container = get(job.value, "container");
      if (container) checkImage(isMap(resolve(container.value)) ? (get(container.value, "image") ?? container) : container);
      for (const service of pairs(get(job.value, "services")?.value)) checkImage(get(service.value, "image") ?? service);
    }
    const runsImage = get(get(doc.contents, "runs")?.value, "image");
    if (runsImage) checkImage(runsImage, { dockerfileOk: true });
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
  // Local actions (uses: ./dir) may live outside .github; check their action.yml too. A local
  // reusable workflow (uses: ./.github/workflows/x.yml) names its file instead of a directory.
  // A local action with neither action.yml nor action.yaml fails: what it runs can't be checked.
  const bad = [];
  for (let i = 0; i < files.length; i++) {
    const locals = [];
    for (const b of findUnpinned(fs.readFileSync(files[i], "utf8"), locals)) bad.push(`${files[i]}:${b.line}: ${b.value}`);
    for (const dir of locals) {
      const action = [dir, path.join(dir, "action.yml"), path.join(dir, "action.yaml")].find(
        (p) => /\.ya?ml$/.test(p) && fs.existsSync(p) && fs.statSync(p).isFile(),
      );
      if (!action) bad.push(`${files[i]}: ${dir}: no action.yml or action.yaml, so its pins can't be checked`);
      else if (!files.some((f) => path.resolve(f) === path.resolve(action))) files.push(action);
    }
  }
  if (bad.length) {
    console.log(bad.join("\n"));
    console.log("::error::Pin every action to a full commit SHA and every Docker image to its digest; give every local action an action.yml.");
    process.exit(1);
  }
  console.log(`${files.length} files checked; every action and image is pinned.`);
}

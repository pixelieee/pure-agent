// Finds what a change left behind, so old code and docs go in the pull request that replaces them:
//   - a source file no entry point reaches, and an export nothing but its own test uses;
//   - a file past MAX_LINES (the files already past it are listed, and may only shrink);
//   - a link, a repository path or a PURE_ variable in the docs that no longer exists.
// It reads names, not types: a name also used for something else counts as used. Run from the repo root:
// node scripts/check-leftovers.mjs
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { importsOf } from "./check-deps.mjs";

/** The most lines a source file may have. */
export const MAX_LINES = 600;
/** Files that were longer when the limit came. Lower a number when its file shrinks; never raise one or add a row. */
export const LONGER = { "packages/core/src/agent.ts": 1560, "packages/code/src/modes/interactive/app.ts": 1150 };
/** How far below its number a file in LONGER may fall before the number must follow. */
const SLACK = 50;
/** AGENTS.md is read into every agent's context, so it stays short. */
const MAX_AGENTS = 10_000;

const walk = (dir, keep) =>
  !fs.existsSync(dir)
    ? []
    : fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        if (["node_modules", "dist", ".git", ".claude"].includes(e.name)) return [];
        const p = path.join(dir, e.name);
        return e.isDirectory() ? walk(p, keep) : keep(e.name) ? [p] : [];
      });

/** The names a file exports where it declares them, with their lines, and how often it uses each identifier. */
export function namesOf(text) {
  const file = ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, true);
  const exported = [];
  const used = new Map();
  for (const s of file.statements) {
    if (!ts.canHaveModifiers(s) || !ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    for (const d of ts.isVariableStatement(s) ? s.declarationList.declarations : [s])
      if (d.name && ts.isIdentifier(d.name)) exported.push({ name: d.name.text, line: file.getLineAndCharacterOfPosition(d.name.pos).line + 1 });
  }
  const visit = (n) => {
    if (ts.isIdentifier(n)) used.set(n.text, (used.get(n.text) ?? 0) + 1);
    ts.forEachChild(n, visit);
  };
  visit(file);
  return { exported, used };
}

/** Files in packages/*\/src that no entry point (index.ts, or a file package.json runs) leads to, and unused exports. */
function checkCode(root, problems) {
  const rel = (f) => path.relative(root, f).split(path.sep).join("/");
  const packages = path.join(root, "packages");
  const files = new Map();
  const todo = [];
  const open = []; // the files whose every export is public: each index.ts, and what it passes on with `export *`
  for (const pkg of fs.existsSync(packages) ? fs.readdirSync(packages) : []) {
    const dir = path.join(packages, pkg);
    for (const f of walk(path.join(dir, "src"), (n) => n.endsWith(".ts"))) files.set(f, fs.readFileSync(f, "utf8"));
    open.push(path.join(dir, "src", "index.ts"));
    const { bin = {} } = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    for (const out of ["dist/index.js", ...Object.values(typeof bin === "string" ? { bin } : bin)])
      todo.push(path.join(dir, out.replace(/^(\.\/)?dist\//, "src/").replace(/\.js$/, ".ts")));
  }
  const from = (f, spec) => path.resolve(path.dirname(f), spec).replace(/\.js$/, ".ts");
  const reached = new Set();
  while (todo.length) {
    const f = todo.pop();
    if (reached.has(f) || !files.has(f)) continue;
    reached.add(f);
    for (const { spec } of importsOf(files.get(f))) if (spec.startsWith(".")) todo.push(from(f, spec));
  }
  for (const f of open) for (const [, spec] of (files.get(f) ?? "").matchAll(/^export \* from "(\.[^"]+)"/gm)) open.push(from(f, spec));
  const names = new Map([...files].map(([f, text]) => [f, namesOf(text)]));
  for (const [f, text] of files) {
    const at = rel(f);
    if (!reached.has(f)) problems.push(`${at}: nothing imports this file; delete it with its tests`);
    for (const { name, line } of open.includes(f) ? [] : names.get(f).exported)
      if (names.get(f).used.get(name) === 1 && ![...names].some(([g, n]) => g !== f && n.used.has(name)))
        problems.push(`${at}:${line}: nothing in packages/*/src uses "${name}"; delete it with its tests`);
    const lines = text.trimEnd().split("\n").length;
    const max = LONGER[at] ?? MAX_LINES;
    if (lines > max) problems.push(`${at}: ${lines} lines, the limit is ${max}; move a part into its own file`);
    else if (at in LONGER && lines < max - SLACK) problems.push(`${at}: down to ${lines} lines; lower its number in scripts/check-leftovers.mjs`);
  }
}

/** Links, paths and variables the docs name that are gone. Changelogs and dated audits tell the past, so they are left out. */
function checkDocs(root, problems) {
  const code = ["packages", "scripts", "test"].flatMap((d) => walk(path.join(root, d), (n) => /\.(ts|mjs|json|ya?ml)$/.test(n)));
  const vars = new Set(code.flatMap((f) => fs.readFileSync(f, "utf8").match(/\bPURE_[A-Z_]*[A-Z]\b/g) ?? []));
  for (const f of walk(root, (n) => n.endsWith(".md") && n !== "CHANGELOG.md")) {
    const at = path.relative(root, f).split(path.sep).join("/");
    if (/^(audits|docs)\/|\/(fixtures|cases)\//.test(at)) continue;
    const gone = (p) => !fs.existsSync(p);
    fs.readFileSync(f, "utf8")
      .split("\n")
      .forEach((text, i) => {
        const say = (what) => problems.push(`${at}:${i + 1}: ${what}`);
        for (const [, link] of text.matchAll(/\]\((?![a-z]+:|#|\/)([^)\s#]+)/g))
          if (gone(path.resolve(path.dirname(f), link))) say(`link to ${link}, which does not exist`);
        for (const [, p] of text.matchAll(/`((?:packages|scripts|test)\/[\w./-]+\.\w+)`/g))
          if (!p.includes("/dist/") && gone(path.join(root, p))) say(`${p} does not exist`);
        for (const [name] of text.matchAll(/\bPURE_[A-Z_]*[A-Z]\b/g)) if (!vars.has(name)) say(`no code reads ${name}`);
      });
  }
  const agents = path.join(root, "AGENTS.md");
  const size = fs.existsSync(agents) ? fs.readFileSync(agents, "utf8").length : 0;
  if (size > MAX_AGENTS) problems.push(`AGENTS.md: ${size} characters, the limit is ${MAX_AGENTS}; turn a rule into a check or cut it`);
}

/** Every leftover, as "path:line: message". */
export function checkLeftovers(root) {
  const problems = [];
  checkCode(root, problems);
  checkDocs(root, problems);
  return problems;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const problems = checkLeftovers(process.cwd());
  for (const p of problems) console.error(p);
  if (problems.length) {
    console.error(
      `\n${problems.length} leftover${problems.length === 1 ? "" : "s"}. A change deletes what it replaces, in the same pull request (AGENTS.md).`,
    );
    process.exit(1);
  }
  console.log("leftovers: none");
}

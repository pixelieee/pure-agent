// The dependency rule of ARCHITECTURE.md, enforced. Every import in packages/*/src/**/*.ts must be allowed by
// the "Dependency rule" table there (read from the file, so the doc and the check cannot drift), must go
// through a package's public entry point (`@pure-agent/x`, never `@pure-agent/x/...`), and must not reach
// into another package with a relative path. Run from the repo root: node scripts/check-deps.mjs
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SCOPE = "@pure-agent/";
/** The one package outside the scope: `pure-harness` is packages/harness. */
const UNSCOPED = /^pure-harness(?=\/|$)/;

/** The table's rows as { package: [packages it may import] }. Throws when the table is missing. */
export function parseRule(markdown) {
  const section = markdown.split(/^## /m).find((s) => s.startsWith("Dependency rule"));
  if (!section) throw new Error('ARCHITECTURE.md has no "## Dependency rule" section');
  const names = (cell) => [...cell.matchAll(/`([a-z0-9-]+)`/g)].map((m) => m[1]);
  const allowed = {};
  for (const line of section.split("\n")) {
    const cells = line.split("|").slice(1, -1);
    if (cells.length !== 2 || /^\s*-+\s*$/.test(cells[0])) continue;
    for (const pkg of names(cells[0])) allowed[pkg] = names(cells[1]);
  }
  if (!Object.keys(allowed).length) throw new Error("the dependency rule table in ARCHITECTURE.md has no rows");
  return allowed;
}

/** Module specifiers a TypeScript file imports or re-exports, with their line numbers. */
export function importsOf(text) {
  const out = [];
  const lineAt = (i) => text.slice(0, i).split("\n").length;
  const patterns = [
    /^[ \t]*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/gm, // import … from "x", export … from "x"
    /^[ \t]*import\s*["']([^"']+)["']/gm, // import "x"
    /\bimport\(\s*["']([^"']+)["']\s*\)/g, // import("x"), typeof import("x")
  ];
  for (const re of patterns) for (const m of text.matchAll(re)) out.push({ spec: m[1], line: lineAt(m.index + m[0].indexOf(m[1])) });
  return out.sort((a, b) => a.line - b.line);
}

const walk = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : e.name.endsWith(".ts") ? [p] : [];
  });

/** Every import that breaks the rule, as "path:line: message". */
export function checkDeps(root) {
  const allowed = parseRule(fs.readFileSync(path.join(root, "ARCHITECTURE.md"), "utf8"));
  const packagesDir = path.join(root, "packages");
  const problems = [];
  for (const pkg of fs.readdirSync(packagesDir).sort()) {
    const src = path.join(packagesDir, pkg, "src");
    if (!fs.existsSync(src)) continue;
    if (!(pkg in allowed)) {
      problems.push(`packages/${pkg}: not in the dependency rule table of ARCHITECTURE.md`);
      continue;
    }
    for (const file of walk(src)) {
      const rel = path.relative(root, file).split(path.sep).join("/");
      for (const { spec: written, line } of importsOf(fs.readFileSync(file, "utf8"))) {
        const spec = written.replace(UNSCOPED, `${SCOPE}harness`);
        const at = `${rel}:${line}`;
        if (spec.startsWith(SCOPE)) {
          const [target, ...deep] = spec.slice(SCOPE.length).split("/");
          const name = written === spec ? `${SCOPE}${target}` : "pure-harness";
          if (deep.length) problems.push(`${at}: "${written}" reaches inside ${name}; import "${name}"`);
          else if (target === pkg) problems.push(`${at}: "${written}" imports its own package; use a relative path`);
          else if (!allowed[pkg].includes(target))
            problems.push(`${at}: ${pkg} may not import ${name} (allowed: ${allowed[pkg].join(", ") || "nothing of ours"})`);
        } else if (spec.startsWith(".")) {
          const inside = path.relative(path.join(packagesDir, pkg), path.resolve(path.dirname(file), spec));
          if (inside.startsWith("..") || path.isAbsolute(inside))
            problems.push(`${at}: "${spec}" leaves packages/${pkg}; import the other package by name`);
        }
      }
    }
  }
  return problems;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  let problems;
  try {
    problems = checkDeps(process.cwd());
  } catch (err) {
    console.error(`check-deps: ${err.message}`);
    process.exit(2);
  }
  for (const p of problems) console.error(p);
  if (problems.length) {
    console.error(`\n${problems.length} import${problems.length === 1 ? "" : "s"} break the dependency rule (ARCHITECTURE.md).`);
    process.exit(1);
  }
  console.log("dependency rule: ok");
}

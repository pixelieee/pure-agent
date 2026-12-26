// The dependency rule of ARCHITECTURE.md, enforced. Every import in packages/*/src/**/*.ts must be allowed by
// the "Dependency rule" table there (read from the file, so the doc and the check cannot drift), must go
// through a package's public entry point (`@pure-agent/x`, never `@pure-agent/x/...`), and must not reach
// into another package with a relative path. Run from the repo root: node scripts/check-deps.mjs
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SCOPE = "@pure-agent/";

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

// A comment matches in one way only, to its own end: with a second way, each comment doubles the time of a failed match.
const COMMENT = String.raw`\/\/[^\n]*\n|\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/`;
/** Spaces and comments, as may stand between the words of an import. */
const GAP = `(?:\\s|${COMMENT})*`;
/** A name that is no identifier: `"a-b" as c`, `c as "a-b"`. */
const QUOTED = String.raw`(?:"[^"\n]*"|'[^'\n]*')`;
/** What stands between `import` and `from`: names and comments, which may hold any character. No other string, no `;`. */
const NAMES = `(?:${COMMENT}|${QUOTED}(?=\\s+as\\b)|(?<=\\bas\\s+)${QUOTED}|[^;"'\`/])*?`;
const SPEC = `["']([^"']+)["']`;
const IMPORTS = [
  new RegExp(`^[ \\t]*(?:import|export)\\b${NAMES}\\bfrom${GAP}${SPEC}`, "gm"), // import … from "x", export … from "x"
  new RegExp(`^[ \\t]*import${GAP}${SPEC}`, "gm"), // import "x"
  new RegExp(`\\bimport\\(${GAP}${SPEC}`, "g"), // import("x"), import("x", { with: … }), typeof import("x")
];

/** Module specifiers a TypeScript file imports or re-exports, with their line numbers. */
export function importsOf(text) {
  const out = [];
  const lineAt = (i) => text.slice(0, i).split("\n").length;
  // The specifier is the last thing in a match, before its quote; a comment may name it earlier.
  for (const re of IMPORTS) for (const m of text.matchAll(re)) out.push({ spec: m[1], line: lineAt(m.index + m[0].lastIndexOf(m[1])) });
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
      for (const { spec, line } of importsOf(fs.readFileSync(file, "utf8"))) {
        const at = `${rel}:${line}`;
        if (spec.startsWith(SCOPE)) {
          const [target, ...deep] = spec.slice(SCOPE.length).split("/");
          if (deep.length) problems.push(`${at}: "${spec}" reaches inside ${SCOPE}${target}; import "${SCOPE}${target}"`);
          else if (target === pkg) problems.push(`${at}: "${spec}" imports its own package; use a relative path`);
          else if (!allowed[pkg].includes(target))
            problems.push(`${at}: ${pkg} may not import ${SCOPE}${target} (allowed: ${allowed[pkg].join(", ") || "nothing of ours"})`);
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

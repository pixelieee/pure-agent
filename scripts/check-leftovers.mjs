// Finds what a change left behind, so old code and docs go in the pull request that replaces them:
//   - a source file no entry point reaches, and an export nothing but its own test uses;
//   - a file past MAX_LINES (the files already past it are listed, and may not grow past their number);
//   - a link, a repository path or a PURE_ variable in the docs that no longer exists.
// It reads the files git tracks or would add, never ignored ones. It reads names, not types: a name also used for
// something else counts as used. Run from the repo root: node scripts/check-leftovers.mjs
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

/** The most lines a source file may have. */
export const MAX_LINES = 600;
/** Files that were longer when the limit came. A number may only go down; never raise one or add a row. */
export const LONGER = { "packages/core/src/agent.ts": 1560, "packages/code/src/modes/interactive/app.ts": 1150 };
/** How far below its number a file in LONGER falls before the check says that the number can go down. */
const SLACK = 50;
/** AGENTS.md is read into every agent's context, so it stays short. */
const MAX_AGENTS = 10_000;
/** What to do about unused code. Not only "delete it": the import may have been dropped by accident. */
const ADVICE = "import it if it should be in use, else delete it with its tests";

const { dirname, join } = path.posix;

/** The files under `root` that git tracks or would add, as paths from `root` with forward slashes. */
function filesOf(root) {
  const out = execFileSync("git", ["ls-files", "-coz", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 });
  return [...new Set(out.split("\0"))].filter((f) => f && fs.existsSync(path.join(root, f)));
}

/**
 * What the check needs from one source file: the names it exports where it declares them, with their lines; how often
 * it uses each identifier; the modules it names (imports, re-exports, `new URL("./x.js", import.meta.url)`); and
 * those it passes on whole (`export *`, `export * as ns`).
 */
export function readSource(text, name = "x.ts") {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const exported = [];
  const used = new Map();
  const specs = [];
  const stars = [];
  for (const s of file.statements) {
    const modifiers = (ts.canHaveModifiers(s) && ts.getModifiers(s)?.map((m) => m.kind)) || [];
    // A default export is imported under any name, so its own name says nothing.
    if (!modifiers.includes(ts.SyntaxKind.ExportKeyword) || modifiers.includes(ts.SyntaxKind.DefaultKeyword)) continue;
    for (const d of ts.isVariableStatement(s) ? s.declarationList.declarations : [s])
      if (d.name && ts.isIdentifier(d.name))
        exported.push({ name: d.name.text, line: file.getLineAndCharacterOfPosition(d.name.getStart()).line + 1 });
  }
  const moduleOf = (n) => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) return n.moduleSpecifier;
    if (ts.isImportTypeNode(n)) return n.argument.literal;
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) return n.arguments[0];
    if (ts.isNewExpression(n) && n.expression.getText() === "URL" && n.arguments?.[1]?.getText() === "import.meta.url") return n.arguments[0];
  };
  const visit = (n) => {
    if (ts.isIdentifier(n)) used.set(n.text, (used.get(n.text) ?? 0) + 1);
    const spec = moduleOf(n);
    if (spec && ts.isStringLiteralLike(spec)) {
      specs.push(spec.text);
      if (ts.isExportDeclaration(n) && !(n.exportClause && ts.isNamedExports(n.exportClause))) stars.push(spec.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  return { exported, used, specs, stars };
}

/** Files in packages/*\/src that nothing package.json names leads to, unused exports, and files that are too long. */
function checkCode(all, read, problems, notes) {
  const packages = all.map((f) => /^packages\/[^/]+(?=\/package\.json$)/.exec(f)?.[0]).filter(Boolean);
  const files = new Map();
  for (const f of all)
    if (/\.tsx?$/.test(f) && packages.some((dir) => f.startsWith(`${dir}/src/`))) files.set(f, { text: read(f), ...readSource(read(f), f) });

  const stem = (f) => f.replace(/(\.d)?\.[jt]sx?$/, "");
  const find = (from, spec) => {
    const target = stem(join(dirname(from), spec));
    return spec.startsWith(".") ? [".ts", ".tsx", ".d.ts"].map((ext) => target + ext).find((f) => files.has(f)) : undefined;
  };
  /** The source files of every dist/ path in a part of a package.json; a `*` stands for any path. */
  const sources = (dir, part) =>
    [...JSON.stringify(part).matchAll(/\bdist\/([^"'\s]+)/g)].flatMap(([, out]) => {
      const [head, tail] = stem(`${dir}/src/${out}`).split("*");
      return [...files.keys()].filter((f) => (tail === undefined ? stem(f) === head : f.startsWith(head) && stem(f).endsWith(tail)));
    });
  const open = new Set(); // the files whose every export is public
  const reached = new Set([...files.keys()].filter((f) => f.endsWith(".d.ts"))); // tsc reads these without an import
  for (const dir of packages) {
    const { main, types, exports, bin, scripts } = JSON.parse(read(`${dir}/package.json`));
    for (const f of sources(dir, [main, types, exports])) open.add(f);
    for (const f of sources(dir, [main, types, exports, bin, scripts])) reached.add(f);
  }
  // A Set visits what is added while it is walked, and each file once, so a cycle ends.
  const follow = (set, key) => {
    for (const f of set) for (const spec of files.get(f)[key]) if (find(f, spec)) set.add(find(f, spec));
  };
  follow(open, "stars");
  follow(reached, "specs");

  for (const [f, { text, exported, used }] of files) {
    if (!reached.has(f)) problems.push(`${f}: nothing imports this file; ${ADVICE}`);
    for (const { name, line } of open.has(f) ? [] : exported)
      if (used.get(name) === 1 && ![...files].some(([g, other]) => g !== f && other.used.has(name)))
        problems.push(`${f}:${line}: nothing in packages/*/src uses "${name}"; ${ADVICE}`);
    const lines = text.trimEnd().split("\n").length;
    const max = LONGER[f] ?? MAX_LINES;
    if (lines > max) problems.push(`${f}: ${lines} lines, the limit is ${max}; move a part into its own file`);
    else if (f in LONGER && lines < max - SLACK)
      notes.push(`${f}: down to ${lines} lines; its number in scripts/check-leftovers.mjs (${max}) can go down`);
  }
}

/** Markdown with its fenced blocks and inline code blanked out; every other character keeps its line. */
function proseOf(text) {
  const blank = (s) => s.replace(/[^\n]/g, " ");
  let fence = "";
  const lines = text.split("\n").map((line) => {
    const [, mark, rest] = /^[\s>]*(?:[-*+]\s+|\d+[.)]\s+)?(`{3,}(?=[^`]*$)|~{3,})(.*)$/.exec(line) ?? [];
    if (!fence) return mark ? blank((fence = mark)) : line;
    if (mark?.startsWith(fence) && !rest.trim()) fence = "";
    return "";
  });
  // Inline code may wrap onto the next line, but not past an empty one.
  return lines.join("\n").replace(/(?<!`)(`+)(?!`)(?:(?!\n\s*\n)[\s\S])*?(?<!`)\1(?!`)/g, blank);
}

/** The file a Markdown link names: without its #anchor or ?query, and with %20 and the like decoded. */
function targetOf(link) {
  const target = link.replace(/[?#].*$/, "");
  try {
    return decodeURIComponent(target);
  } catch {
    return target; // a plain % in a file name
  }
}

/** Links, paths and variables the docs name that are gone. Changelogs and dated audits tell the past, so they are left out. */
function checkDocs(all, read, problems) {
  const known = new Set(["."]);
  for (const f of all) for (let p = f; !known.has(p); p = dirname(p)) known.add(p);
  const exists = (p) => known.has(join(p).replace(/(?<=.)\/$/, ""));
  const code = all.filter((f) => /^(packages|scripts|test)\/.*\.(tsx?|mjs|json|ya?ml)$/.test(f));
  const vars = new Set(code.flatMap((f) => read(f).match(/\bPURE_[A-Z_]*[A-Z]\b/g) ?? []));
  for (const f of all) {
    if (!f.endsWith(".md") || /(^|\/)CHANGELOG\.md$|^(audits|docs)\/|\/(fixtures|cases)\//.test(f)) continue;
    const pkg = /^packages\/[^/]+/.exec(f)?.[0] ?? ".";
    const prose = proseOf(read(f)).split("\n");
    for (const [i, text] of read(f).split("\n").entries()) {
      const say = (what) => problems.push(`${f}:${i + 1}: ${what}`);
      for (const [, quoted, plain] of prose[i].matchAll(/\]\((?:<([^>]*)>|((?:[^\s()]|\([^\s()]*\))+))/g)) {
        const link = quoted ?? plain;
        if (/^([a-z][a-z\d+.-]*:|[#?/]|$)/i.test(link)) continue;
        if (!exists(join(dirname(f), targetOf(link)))) say(`link to ${link}, which does not exist`);
      }
      for (const [, p] of text.matchAll(/`((?:packages|scripts|test)\/[\w./-]+\.\w+)`/g))
        if (!p.includes("/dist/") && !exists(p) && !exists(join(pkg, p))) say(`${p} does not exist`);
      for (const [name] of text.matchAll(/\bPURE_[A-Z_]*[A-Z]\b/g)) if (!vars.has(name)) say(`no code reads ${name}`);
    }
  }
  const size = all.includes("AGENTS.md") ? read("AGENTS.md").length : 0;
  if (size > MAX_AGENTS) problems.push(`AGENTS.md: ${size} characters, the limit is ${MAX_AGENTS}; turn a rule into a check or cut it`);
}

/** Every leftover as "path:line: message" in `problems`, and what is only worth knowing in `notes`. `all`: the files to read. */
export function checkLeftovers(root, all = filesOf(root)) {
  const problems = [];
  const notes = [];
  const read = (f) => fs.readFileSync(path.join(root, f), "utf8").replaceAll("\r\n", "\n");
  checkCode(all, read, problems, notes);
  checkDocs(all, read, problems);
  return { problems, notes };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { problems, notes } = checkLeftovers(process.cwd());
  for (const n of notes) console.log(`note: ${n}`);
  for (const p of problems) console.error(p);
  if (problems.length) {
    console.error(
      `\n${problems.length} leftover${problems.length === 1 ? "" : "s"}. A change deletes what it replaces, in the same pull request (AGENTS.md).`,
    );
    process.exit(1);
  }
  console.log("leftovers: none");
}

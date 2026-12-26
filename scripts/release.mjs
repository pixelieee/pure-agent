#!/usr/bin/env node
// Releases: every package carries the same version (lockstep), and a release is a commit that sets it.
//
//   node scripts/release.mjs version 0.2.0   set the version everywhere and close the changelogs' Unreleased sections
//   node scripts/release.mjs check v0.2.0    a tag matches the packages, their pins and their changelogs (CI)
//   node scripts/release.mjs notes 0.2.0     the GitHub Release notes, from the changelogs
//   node scripts/release.mjs publish         npm publish in dependency order, skipping versions already there (CI)
//
// See RELEASING.md for the whole procedure.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(self), "..");
const IDENTIFIER = /(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)/.source;
const SEMVER = new RegExp(String.raw`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-${IDENTIFIER}(?:\.${IDENTIFIER})*)?$`);
const dependencyFields = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
const lockFile = path.join(root, "package-lock.json");
/** Release notes list the packages in this order: the product first, then the SDK, then the rest. */
const NOTES_ORDER = ["code", "harness", "core", "ai", "tui", "mcp", "team", "bench"];

const readJson = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const writeJson = (f, v) => fs.writeFileSync(f, `${JSON.stringify(v, null, 2)}\n`);
const rootPkg = readJson(path.join(root, "package.json"));
/** The workspace packages: dir, file, manifest. */
const packages = rootPkg.workspaces.map((dir) => {
  const file = path.join(root, dir, "package.json");
  return { dir, file, pkg: readJson(file) };
});
const names = new Set(packages.map((p) => p.pkg.name));
const changelog = (p) => path.join(root, p.dir, "CHANGELOG.md");

function die(msg) {
  console.error(`release: ${msg}`);
  process.exit(1);
}

/** Packages ordered so each comes after the workspace packages it depends on. */
function publishOrder() {
  const out = [];
  const seen = new Set();
  const visit = (p) => {
    if (seen.has(p.pkg.name)) return;
    seen.add(p.pkg.name);
    for (const dep of Object.keys(p.pkg.dependencies ?? {})) {
      const d = packages.find((q) => q.pkg.name === dep);
      if (d) visit(d);
    }
    out.push(p);
  };
  for (const p of packages) visit(p);
  return out;
}

/** The body of `## [heading]` in a changelog, up to the next `## ` heading; undefined if absent. */
function section(text, heading) {
  const start = text.indexOf(`\n## [${heading}]`);
  if (start < 0) return undefined;
  const newline = text.indexOf("\n", start + 1);
  const bodyStart = newline < 0 ? text.length : newline + 1;
  const next = text.indexOf("\n## ", bodyStart - 1);
  return { start: start + 1, bodyStart, end: next < 0 ? text.length : next + 1, body: text.slice(bodyStart, next < 0 ? text.length : next + 1) };
}

/** Close a changelog's Unreleased section as `version`, leaving an empty Unreleased above it. */
export function closeChangelog(text, version, date) {
  const s = section(text, "Unreleased");
  if (!s) throw new Error("no ## [Unreleased] section");
  // Before the first release each changelog said "Not yet published." and that SemVer would come later.
  let body = s.body.replace(/^\s*Not yet published\.\s*/, "\n").trim();
  if (!body) body = "No changes in this package.";
  const head = text
    .slice(0, s.start)
    .replace(
      /and the package will follow\s+\[Semantic Versioning\]\(https:\/\/semver\.org\/\) from its first release\./,
      "and the package follows\n[Semantic Versioning](https://semver.org/).",
    );
  return `${head}## [Unreleased]\n\n## [${version}] - ${date}\n\n${body}\n${s.end < text.length ? "\n" : ""}${text.slice(s.end)}`;
}

function versionProblems(pkg, label, version) {
  const problems = [];
  if (pkg.version !== version) problems.push(`${label} is ${pkg.version}, not ${version}`);
  for (const field of dependencyFields) {
    for (const [dep, want] of Object.entries(pkg[field] ?? {}))
      if (names.has(dep) && want !== version) problems.push(`${label} ${field} pins ${dep}@${want}, not ${version}`);
  }
  return problems;
}

function setVersion(version) {
  if (!SEMVER.test(version)) die(`not a version: ${version}`);
  const date = new Date().toISOString().slice(0, 10);
  const lock = readJson(lockFile);
  const updates = packages.map((p) => {
    // Edit the text, not the parsed object, so the file keeps its formatting.
    let json = fs.readFileSync(p.file, "utf8").replace(/^( {2}"version": )"[^"]*"/m, `$1"${version}"`);
    for (const dep of names) json = json.replaceAll(new RegExp(`("${dep.replace("/", "\\/")}": )"[^"]*"`, "g"), `$1"${version}"`);
    const pkg = JSON.parse(json);
    const problems = versionProblems(pkg, p.pkg.name, version);
    if (problems.length) die(problems.join("\n"));
    const log = changelog(p);
    const text = fs.readFileSync(log, "utf8");
    if (section(text, version)) die(`${path.relative(root, log)} already has a ${version} section`);
    const entry = lock.packages?.[p.dir];
    if (!entry) die(`package-lock.json has no entry for ${p.dir}`);
    entry.version = version;
    for (const field of dependencyFields) {
      for (const dep of Object.keys(entry[field] ?? {})) if (names.has(dep)) entry[field][dep] = version;
    }
    return { p, pkg, json, log, text: closeChangelog(text, version, date) };
  });
  for (const { p, pkg, json, log, text } of updates) {
    fs.writeFileSync(p.file, json);
    fs.writeFileSync(log, text);
    p.pkg = pkg;
  }
  writeJson(lockFile, lock);
  console.log(`set ${packages.length} packages to ${version}; changelogs closed as ${version} - ${date}`);
  console.log(`next: commit "chore(release): v${version}", open a pull request, merge it, then tag that commit v${version} and push the tag`);
}

/** Problems that keep `tag` from being released from this tree; empty when it can be. */
export function checkTag(tag) {
  const problems = [];
  const version = tag.replace(/^v/, "");
  if (!tag.startsWith("v") || !SEMVER.test(version)) return [`not a release tag: ${tag}`];
  const lock = readJson(lockFile);
  for (const p of packages) {
    problems.push(...versionProblems(p.pkg, p.pkg.name, version));
    const entry = lock.packages?.[p.dir];
    if (entry) problems.push(...versionProblems(entry, `package-lock.json ${p.dir}`, version));
    else problems.push(`package-lock.json has no entry for ${p.dir}`);
    if (p.pkg.private) problems.push(`${p.pkg.name} is private`);
    if (!section(fs.readFileSync(changelog(p), "utf8"), version)) problems.push(`${p.dir}/CHANGELOG.md has no ## [${version}] section`);
  }
  return problems;
}

/** Markdown release notes for `version`, from each package's changelog section. */
export function notes(version) {
  const parts = [
    // How to install comes from the workflow: the release asset always, npm only when it publishes there.
    `Every package is at ${version}. The \`pure\` command is \`@pure-agent/code\`; agents are built with \`pure-harness\`, in \`packages/harness\`.`,
  ];
  for (const short of NOTES_ORDER) {
    const p = packages.find((q) => q.dir === `packages/${short}`);
    if (!p) continue;
    const s = section(fs.readFileSync(changelog(p), "utf8"), version);
    if (!s) die(`${p.dir}/CHANGELOG.md has no ## [${version}] section`);
    const body = s.body.trim().replace(/^### /gm, "#### ");
    parts.push(`### ${p.pkg.name}\n\n${body}`);
  }
  return `${parts.join("\n\n")}\n`;
}

/** Whether `name@version` is already on the registry. */
function published(name, version) {
  const spec = `${name}@${version}`;
  let result;
  try {
    result = execFileSync("npm", ["view", spec, "version"], { encoding: "utf8", stdio: "pipe", shell: process.platform === "win32" }).trim();
  } catch (err) {
    const code = /^npm (?:ERR!|error) code (\S+)\r?$/m.exec(err.stderr ?? "")?.[1];
    if (code === "E404") return false;
    throw err;
  }
  if (result !== version) throw new Error(`npm view ${spec} returned unexpected output: ${JSON.stringify(result)}`);
  return true;
}

/** The npm accounts that can publish `name`. */
function maintainers(name) {
  const out = execFileSync("npm", ["view", name, "maintainers", "--json"], { encoding: "utf8", stdio: "pipe", shell: process.platform === "win32" });
  return [JSON.parse(out)].flat().map((m) => (typeof m === "string" ? m.split(" ")[0] : m.name));
}

/**
 * Stop unless the package on npm called `name` is ours. Only we can publish in the @pure-agent scope; a name outside
 * it could be someone else's, and skipping their version as "already published" would release theirs as ours.
 */
function checkOwner(name) {
  if (name.startsWith("@pure-agent/")) return;
  const ours = maintainers("@pure-agent/ai");
  const theirs = maintainers(name).filter((m) => !ours.includes(m));
  if (theirs.length) die(`${name} on npm belongs to ${theirs.join(", ")}, who can't publish @pure-agent/ai: not publishing`);
}

function publish(dryRun) {
  const version = packages[0].pkg.version;
  const problems = checkTag(`v${version}`);
  if (problems.length) die(problems.join("\n"));
  const tag = version.includes("-") ? "next" : "latest";
  for (const p of publishOrder()) {
    if (!dryRun && published(p.pkg.name, version)) {
      checkOwner(p.pkg.name);
      console.log(`${p.pkg.name}@${version} is already published`);
      continue;
    }
    const args = ["publish", `--workspace=${p.dir}`, "--access", "public", "--tag", tag, ...(dryRun ? ["--dry-run"] : ["--provenance"])];
    console.log(`npm ${args.join(" ")}`);
    execFileSync("npm", args, { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
  }
}

// Compare real paths: import.meta.url has symlinks and junctions resolved (and, on Windows, the true letter case),
// process.argv[1] doesn't. Comparing them as given made every command a silent no-op through a linked checkout (#208).
const realPath = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};
const isMain = !!process.argv[1] && realPath(process.argv[1]) === realPath(self);
if (isMain) {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === "version") setVersion(arg ?? die("usage: release.mjs version <x.y.z>"));
  else if (cmd === "check") {
    const problems = checkTag(arg ?? die("usage: release.mjs check <vX.Y.Z>"));
    if (problems.length) die(problems.join("\n"));
    console.log(`${arg}: every package matches`);
  } else if (cmd === "notes") process.stdout.write(notes(arg ?? die("usage: release.mjs notes <x.y.z>")));
  else if (cmd === "order")
    console.log(
      publishOrder()
        .map((p) => p.pkg.name)
        .join("\n"),
    );
  else if (cmd === "publish") publish(process.argv.includes("--dry-run"));
  else die("usage: release.mjs version <x.y.z> | check <vX.Y.Z> | notes <x.y.z> | order | publish [--dry-run]");
}

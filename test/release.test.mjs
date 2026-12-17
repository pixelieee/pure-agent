// scripts/release.mjs: one version for every package, changelogs closed, notes, and the tag check.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { closeChangelog } from "../scripts/release.mjs";

const root = path.resolve(import.meta.dirname, "..");
const LOG = `# Changelog

All notable changes are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package will follow
[Semantic Versioning](https://semver.org/) from its first release.

## [Unreleased]

Not yet published. The package was called \`cli\` until #70.

### Added

- A thing.
`;

test("closing a changelog: the Unreleased section becomes the version, an empty one stays above", () => {
  const out = closeChangelog(LOG, "0.1.0", "2026-12-14");
  assert.match(out, /and the package follows\n\[Semantic Versioning\]\(https:\/\/semver\.org\/\)\.\n/);
  assert.match(out, /## \[Unreleased\]\n\n## \[0\.1\.0\] - 2026-12-14\n\nThe package was called `cli` until #70\.\n\n### Added\n\n- A thing\.\n$/);
  assert.doesNotMatch(out, /Not yet published/);
  const next = closeChangelog(`${out}`, "0.2.0", "2027-01-01");
  assert.match(next, /## \[Unreleased\]\n\n## \[0\.2\.0\] - 2027-01-01\n\nNo changes in this package\.\n\n## \[0\.1\.0\]/);
});

test("an empty Unreleased heading at EOF does not copy the changelog header", () => {
  const log = "# Changelog\n\n## [Unreleased]";
  assert.equal(closeChangelog(log, "1.0.0", "2027-01-01"), `${log}\n\n## [1.0.0] - 2027-01-01\n\nNo changes in this package.\n`);
});

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pure-release-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keep = (src) => {
    const rel = path.relative(root, src).replaceAll("\\", "/");
    return (
      rel === "" ||
      rel === "scripts" ||
      rel === "packages" ||
      /^packages\/[^/]+$/.test(rel) ||
      /(^|\/)(package\.json|package-lock\.json|CHANGELOG\.md|release\.mjs)$/.test(rel)
    );
  };
  fs.cpSync(root, dir, { recursive: true, filter: keep });
  const read = (file) => fs.readFileSync(path.join(dir, file), "utf8");
  const write = (file, text) => fs.writeFileSync(path.join(dir, file), text);
  const run = (...args) => execFileSync(process.execPath, ["scripts/release.mjs", ...args], { cwd: dir, encoding: "utf8", stdio: "pipe" });
  const current = JSON.parse(read("packages/code/package.json")).version;
  const dirs = JSON.parse(read("package.json")).workspaces;
  const logs = dirs.map((d) => read(`${d}/CHANGELOG.md`));
  let patch = 0;
  function next(suffix = "") {
    let version;
    do {
      version = `0.1.${patch++}${suffix}`;
    } while (version === current || logs.some((log) => log.includes(`## [${version}]`)));
    return version;
  }
  return { dir, dirs, read, write, run, current, next };
}

test("version, check and notes on a copy of the workspace", (t) => {
  const { read, run, current, next } = workspace(t);
  const version = next();
  assert.throws(
    () => run("check", `v${version}`),
    (err) => err.stderr.includes(`is ${current}, not ${version}`),
  );
  run("version", version);
  assert.match(run("check", `v${version}`), /every package matches/);
  const code = JSON.parse(read("packages/code/package.json"));
  assert.equal(code.version, version);
  assert.equal(code.dependencies["@pure-agent/core"], version);
  assert.equal(JSON.parse(read("package-lock.json")).packages["packages/code"].dependencies["@pure-agent/core"], version);
  const notes = run("notes", version);
  assert.ok(notes.startsWith(`Every package is at ${version}.`));
  assert.doesNotMatch(notes, /npm install/, "how to install is the workflow's to say: npm may be off");
  assert.ok(notes.indexOf("### @pure-agent/code") < notes.indexOf("### @pure-agent/core"), "the product comes first");
  assert.throws(
    () => run("version", version),
    (err) => err.stderr.includes(`already has a ${version} section`),
  );
  assert.deepEqual(run("order").trim().split("\n").slice(0, 2), ["@pure-agent/ai", "@pure-agent/core"]);
});

test("only numeric prerelease identifiers forbid leading zeros", (t) => {
  const { run, next } = workspace(t);
  for (const version of ["1.0", "0.1.0-01", "0.1.0-rc.01"]) assert.throws(() => run("version", version), /not a version/);
  for (const suffix of ["-rc.1", "-0", "-0a"]) {
    const version = next(suffix);
    run("version", version);
    assert.match(run("check", `v${version}`), /every package matches/);
  }
});

test("a failed version preflight leaves every release file unchanged", (t) => {
  const { dirs, read, write, run, next } = workspace(t);
  const version = next();
  const last = dirs.at(-1);
  const files = ["package-lock.json", ...dirs.flatMap((d) => [`${d}/package.json`, `${d}/CHANGELOG.md`])];
  function reject(file, text, reason) {
    const original = read(file);
    write(file, text);
    const before = files.map(read);
    assert.throws(() => run("version", version), reason);
    assert.deepEqual(files.map(read), before);
    write(file, original);
  }
  const log = `${last}/CHANGELOG.md`;
  reject(log, `${read(log)}\n## [${version}]\n`, /already has/);
  reject(log, "# Changelog\n", /no ## \[Unreleased\]/);
  const lock = JSON.parse(read("package-lock.json"));
  delete lock.packages[last];
  reject("package-lock.json", JSON.stringify(lock), /no entry/);
  const manifest = "packages/code/package.json";
  reject(manifest, read(manifest).replace('"version": ', '"version":'), /@pure-agent\/code is/);
  reject(manifest, read(manifest).replace('"@pure-agent/core": ', '"@pure-agent/core":'), /pins @pure-agent\/core/);
});

test("check validates all workspace pins and lockfile entries", (t) => {
  const { read, write, run, next, current } = workspace(t);
  const version = next();
  run("version", version);
  const code = JSON.parse(read("packages/code/package.json"));
  const lock = JSON.parse(read("package-lock.json"));
  const entry = lock.packages["packages/code"];
  entry.version = current;
  delete lock.packages["packages/ai"];
  const fields = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
  for (const field of fields) {
    code[field] = { "@pure-agent/core": current };
    entry[field] = { "@pure-agent/core": current };
  }
  write("packages/code/package.json", JSON.stringify(code));
  write("package-lock.json", JSON.stringify(lock));
  assert.throws(
    () => run("check", `v${version}`),
    (err) => {
      assert.match(err.stderr, /package-lock.json has no entry for packages\/ai/);
      assert.ok(err.stderr.includes(`package-lock.json packages/code is ${current}`));
      for (const field of fields) {
        assert.ok(err.stderr.includes(`@pure-agent/code ${field} pins @pure-agent/core@${current}`));
        assert.ok(err.stderr.includes(`package-lock.json packages/code ${field} pins @pure-agent/core@${current}`));
      }
      return true;
    },
  );
});

test("publish proceeds only when npm view confirms the version is missing", (t) => {
  const { dir, read, write, run, next } = workspace(t);
  write("package.json", JSON.stringify({ workspaces: ["packages/ai"] }));
  const version = next("-rc.1");
  run("version", version);
  function publish(output, status) {
    write("calls", "");
    if (process.platform === "win32") {
      write("npm.cmd", `@echo off\r\necho %1>>calls\r\nif "%1"=="publish" exit /b 0\r\n${output}\r\nexit /b ${status}\r\n`);
    } else {
      write("npm", `#!/bin/sh\necho "$1" >> calls\nif [ "$1" = publish ]; then exit 0; fi\n${output}\nexit ${status}\n`);
      fs.chmodSync(path.join(dir, "npm"), 0o755);
    }
    const env = { PATH: dir, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec };
    execFileSync(process.execPath, ["scripts/release.mjs", "publish"], { cwd: dir, env, stdio: "pipe" });
  }
  const calls = () => read("calls").trim().split(/\r?\n/);
  publish(`echo ${version}`, 0);
  assert.deepEqual(calls(), ["view"]);
  for (const prefix of ["npm error", "npm ERR!"]) {
    publish(`1>&2 echo ${prefix} code E404`, 1);
    assert.deepEqual(calls(), ["view", "publish"]);
  }
  for (const output of ["", "echo unexpected"]) {
    assert.throws(() => publish(output, 0), /unexpected output/);
    assert.deepEqual(calls(), ["view"]);
  }
  for (const [output, reason] of [
    ["1>&2 echo npm error code E403\n1>&2 echo npm error 403 Forbidden - @pure-agent/ai@0.2.0-E404", /E403/],
    ["1>&2 echo npm error code ETIMEDOUT\n1>&2 echo npm warn cache 404 Not Found", /ETIMEDOUT/],
    ["echo npm error code E404", /npm view/],
    ["1>&2 echo npm error code E500", /E500/],
    ["1>&2 echo unknown", /unknown/],
  ]) {
    assert.throws(() => publish(output, 1), reason);
    assert.deepEqual(calls(), ["view"]);
  }
});

test("CLI runs when invoked through a symlinked or junctioned path (#208)", (t) => {
  const { dir, next } = workspace(t);
  const realDir = fs.realpathSync.native(dir);
  const linkBase = fs.mkdtempSync(path.join(os.tmpdir(), "pure-release-link-"));
  t.after(() => fs.rmSync(linkBase, { recursive: true, force: true }));
  const linkDir = path.join(linkBase, "repo");
  fs.symlinkSync(realDir, linkDir, process.platform === "win32" ? "junction" : "dir");
  const bad = next();
  assert.throws(
    () => execFileSync(process.execPath, ["scripts/release.mjs", "check", `v${bad}`], { cwd: linkDir, encoding: "utf8", stdio: "pipe" }),
    (err) => err.stderr.includes(`not ${bad}`),
  );
  const script = path.join(linkDir, "scripts", "release.mjs");
  const order = execFileSync(process.execPath, [script, "order"], { cwd: realDir, encoding: "utf8", stdio: "pipe" });
  assert.deepEqual(order.trim().split("\n").slice(0, 2), ["@pure-agent/ai", "@pure-agent/core"]);
});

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

test("version, check and notes on a copy of the workspace", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pure-release-"));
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
  const run = (...args) => execFileSync(process.execPath, ["scripts/release.mjs", ...args], { cwd: dir, encoding: "utf8" });
  assert.throws(() => run("check", "v0.3.0"), /is 0\.1\.0, not 0\.3\.0/);
  run("version", "0.3.0");
  assert.match(run("check", "v0.3.0"), /every package matches/);
  const code = JSON.parse(fs.readFileSync(path.join(dir, "packages/code/package.json"), "utf8"));
  assert.equal(code.version, "0.3.0");
  assert.equal(code.dependencies["@pure-agent/core"], "0.3.0");
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(dir, "package-lock.json"), "utf8")).packages["packages/code"].dependencies["@pure-agent/core"],
    "0.3.0",
  );
  const notes = run("notes", "0.3.0");
  assert.match(notes, /^Every package is at 0\.3\.0\./);
  assert.ok(notes.indexOf("### @pure-agent/code") < notes.indexOf("### @pure-agent/core"), "the product comes first");
  assert.throws(() => run("version", "0.3.0"), /already has a 0\.3\.0 section/);
  assert.throws(() => run("version", "1.0"), /not a version/);
  assert.deepEqual(run("order").trim().split("\n").slice(0, 2), ["@pure-agent/ai", "@pure-agent/core"]);
});

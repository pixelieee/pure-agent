import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pure-test-")));

describe("cli", () => {
  const cli = path.join(root, "packages/cli/dist/cli.js");
  test("--help", () => {
    const r = spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /--rpc/);
  });
  test("bad arguments exit 2", () => {
    const r = spawnSync(process.execPath, [cli, "--effort", "huge", "x"], { encoding: "utf8" });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--effort/);
  });
  test("--rpc: ready, then errors for bad input", () => {
    const r = spawnSync(process.execPath, [cli, "--rpc", "-C", tmp()], { input: '{"type":"bogus"}\nnot json\n{"type":"interrupt"}\n', encoding: "utf8" });
    const lines = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines[0].type, "ready");
    assert.deepEqual(lines.slice(1).map((l) => l.message), ["unknown type: bogus", "invalid JSON", "nothing is running"]);
  });
});

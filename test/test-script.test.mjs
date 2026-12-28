// scripts/test.mjs decides whether `npm test` passes: run here as a copy in a small repository of its own.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../scripts/test.mjs", import.meta.url));

/** Run the script over one package with these test files. `left`: what is in the temporary folder afterwards. */
function run(t, files) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "test-script-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const [root, temp] = ["repo", "temp"].map((name) => path.join(base, name));
  for (const dir of [temp, path.join(root, "scripts"), path.join(root, "packages/a/test")]) fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(root, "scripts/test.mjs"));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, "packages/a/test", name), text);
  // Without the mark of this run: with it a test runner in a test would do nothing.
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const r = spawnSync(process.execPath, ["scripts/test.mjs"], {
    cwd: root,
    encoding: "utf8",
    env: { ...env, TMPDIR: temp, TEMP: temp, TMP: temp },
  });
  return { ...r, root, left: fs.readdirSync(temp) };
}

const LEAVES_A_FILE =
  'import fs from "node:fs"; import os from "node:os"; fs.writeFileSync(os.tmpdir() + "/left", "x"); fs.writeFileSync("ran", os.tmpdir());';

describe("scripts/test.mjs", () => {
  test("passes when the tests pass, and removes what they left in their temporary folder", (t) => {
    const r = run(t, { "one.test.mjs": LEAVES_A_FILE });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(fs.readFileSync(path.join(r.root, "ran"), "utf8"), /pt-/);
    assert.deepEqual(r.left, []);
  });

  test("fails when one test fails, and removes the folder too", (t) => {
    const r = run(t, { "one.test.mjs": LEAVES_A_FILE, "two.test.mjs": 'throw new Error("no");' });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.ok(fs.existsSync(path.join(r.root, "ran")));
    assert.deepEqual(r.left, []);
  });

  test("fails and starts nothing when there are no test files", (t) => {
    const r = run(t, { "helpers.mjs": LEAVES_A_FILE });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /No test files found/);
    assert.equal(r.stdout, "");
    assert.equal(fs.existsSync(path.join(r.root, "ran")), false);
  });
});

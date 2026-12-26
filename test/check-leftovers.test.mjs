import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkLeftovers, LONGER, MAX_LINES, namesOf } from "../scripts/check-leftovers.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BASE = {
  "packages/a/package.json": `{ "bin": { "a": "./dist/main.js" } }`,
  "packages/a/src/index.ts": `export { used } from "./used.js";\nexport * from "./types.js";\n`,
  "packages/a/src/main.ts": `import { used } from "./used.js";\nused();\n`,
  "packages/a/src/used.ts": `export const used = () => process.env.PURE_HOME;\n`,
  "packages/a/src/types.ts": `export interface Public {\n  x: 1;\n}\n`,
};

/** The leftovers of a throwaway repo made of BASE and `files` ({ relative path: text }). */
function leftovers(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "check-leftovers-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries({ ...BASE, ...files })) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return checkLeftovers(root);
}
const lines = (n) => "//\n".repeat(n);

describe("check-leftovers", () => {
  test("this repository has none, and the command says so", () => {
    const r = spawnSync(process.execPath, ["scripts/check-leftovers.mjs"], { cwd: ROOT, encoding: "utf8" });
    assert.equal(r.stderr, "");
    assert.equal(r.status, 0);
  });

  test("entry points, what they reach and what an index passes on are in use", (t) => assert.deepEqual(leftovers(t, {}), []));

  test("a file nothing imports", (t) => {
    const found = leftovers(t, { "packages/a/src/old.ts": `import { used } from "./used.js";\nused();\n` });
    assert.deepEqual(found, ["packages/a/src/old.ts: nothing imports this file; delete it with its tests"]);
  });

  test("an export only its test uses; a comment that names it does not count", (t) => {
    const found = leftovers(t, {
      "packages/a/src/used.ts": `// old() came first\nexport const used = () => process.env.PURE_HOME;\nexport function old() {}\n`,
      "packages/a/test/used.test.mjs": `import { old } from "../dist/used.js";\nold();\n`,
    });
    assert.deepEqual(found, [`packages/a/src/used.ts:3: nothing in packages/*/src uses "old"; delete it with its tests`]);
  });

  test("a file over the limit, and one exactly at it", (t) => {
    const at = (n) => leftovers(t, { "packages/a/src/types.ts": lines(n) });
    assert.deepEqual(at(MAX_LINES), []);
    assert.match(at(MAX_LINES + 1).join(), /types\.ts: 601 lines, the limit is 600/);
  });

  test("a file that was longer may shrink but not grow, and its number follows", (t) => {
    const [name, max] = Object.entries(LONGER)[0];
    const at = (n) => leftovers(t, { "packages/core/package.json": "{}", "packages/core/src/index.ts": `import "./agent.js";\n`, [name]: lines(n) });
    assert.deepEqual(at(max), []);
    assert.match(at(max + 1).join(), /the limit is 1560/);
    assert.match(at(max - 51).join(), /lower its number/);
  });

  test("docs: dead links, paths and variables; changelogs and audits may name them", (t) => {
    const text = "[a](gone.md) [b](README.md#top) [c](https://x.dev) `packages/a/src/gone.ts` `packages/a/dist/main.js` PURE_GONE PURE_HOME\n";
    const found = leftovers(t, { "README.md": text, "CHANGELOG.md": text, "audits/old.md": text });
    assert.deepEqual(found, [
      "README.md:1: link to gone.md, which does not exist",
      "README.md:1: packages/a/src/gone.ts does not exist",
      "README.md:1: no code reads PURE_GONE",
    ]);
  });

  test("AGENTS.md stays short", (t) => assert.match(leftovers(t, { "AGENTS.md": "x".repeat(10_001) }).join(), /AGENTS\.md: 10001 characters/));

  test("exports are read from every kind of declaration", () => {
    const { exported } = namesOf("export const a = 1, b = 2;\nexport async function c() {}\nexport type D = 1;\nexport class E {}\nconst f = 1;\n");
    assert.deepEqual(
      exported.map((e) => `${e.name}:${e.line}`),
      ["a:1", "b:1", "c:2", "D:3", "E:4"],
    );
  });
});

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkLeftovers, LONGER, MAX_LINES, readSource } from "../scripts/check-leftovers.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = path.join(ROOT, "scripts/check-leftovers.mjs");
const ADVICE = "import it if it should be in use, else delete it with its tests";
const BASE = {
  "packages/a/package.json": `{ "main": "dist/index.js", "bin": { "a": "./dist/main.js" } }`,
  "packages/a/src/index.ts": `export { used } from "./used.js";\nexport * from "./types.js";\n`,
  "packages/a/src/main.ts": `import { used } from "./used.js";\nused();\n`,
  "packages/a/src/used.ts": `export const used = () => process.env.PURE_HOME;\n`,
  "packages/a/src/types.ts": `export interface Public {\n  x: 1;\n}\n`,
};

/** A throwaway folder made of BASE and `files` ({ relative path: text }). */
function folder(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "check-leftovers-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries({ ...BASE, ...files })) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return root;
}
/** The problems and notes for such a folder, all of its files read. */
const check = (t, files) => checkLeftovers(folder(t, files), Object.keys({ ...BASE, ...files }));
const leftovers = (t, files) => check(t, files).problems;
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
    assert.deepEqual(found, [`packages/a/src/old.ts: nothing imports this file; ${ADVICE}`]);
  });

  test("an export only its test uses; a comment that names it does not count", (t) => {
    const found = leftovers(t, {
      "packages/a/src/used.ts": `// old() came first\nexport const used = () => process.env.PURE_HOME;\nexport function old() {}\n`,
      "packages/a/test/used.test.mjs": `import { old } from "../dist/used.js";\nold();\n`,
    });
    assert.deepEqual(found, [`packages/a/src/used.ts:3: nothing in packages/*/src uses "old"; ${ADVICE}`]);
  });

  test("a file is in use however a module names it", (t) => {
    const main = [
      "import {",
      "  a, // one; two",
      '} from "./a.js";',
      'let b: import("./b.js").B;',
      'new Worker(new URL("./worker.js", import.meta.url));',
      'const text = "import { c } from \'./c.js\'"; // import "./c.js";',
      "a(b, text);",
    ].join("\n");
    const found = leftovers(t, {
      "packages/a/src/main.ts": main,
      "packages/a/src/a.ts": "export const a = () => {};\n",
      "packages/a/src/b.ts": "export type B = 1;\n",
      "packages/a/src/worker.ts": "",
      "packages/a/src/c.ts": "",
    });
    assert.deepEqual(found, [`packages/a/src/c.ts: nothing imports this file; ${ADVICE}`]);
  });

  test("package.json names the entry points: main, exports, bin and scripts", (t) => {
    const files = {
      "packages/b/package.json": JSON.stringify({
        main: "./dist/lib.js",
        exports: { "./sub": { types: "./dist/sub.d.ts", default: "./dist/sub.js" }, "./many/*": "./dist/many/*.js" },
        bin: "dist/cli.js",
        scripts: { postinstall: "node dist/setup.js" },
      }),
      "packages/b/src/lib.ts": "export const lib = 1;\n",
      "packages/b/src/sub.tsx": "export const sub = <b>x</b>;\n",
      "packages/b/src/many/one.ts": "export const one = 1;\n",
      "packages/b/src/cli.ts": "",
      "packages/b/src/setup.ts": "export const setup = 1;\n",
      "packages/b/src/globals.d.ts": "declare const GLOBAL: string;\n",
    };
    assert.deepEqual(leftovers(t, files), [`packages/b/src/setup.ts:1: nothing in packages/*/src uses "setup"; ${ADVICE}`]);
  });

  test("what an index passes on whole is public, in every form, and a cycle ends", (t) => {
    const found = leftovers(t, {
      "packages/a/src/index.ts":
        'export * as ns from "./ns.js";\nexport type * from "./types.js";\nexport *\n  from "./many.js";\nexport { named } from "./named.js";\n',
      "packages/a/src/ns.ts": "export const inNs = 1;\n",
      "packages/a/src/many.ts": 'export * from "./index.js";\nexport const many = 1;\n',
      "packages/a/src/named.ts": "export const named = 1;\nexport const other = 1;\n",
    });
    assert.deepEqual(found, [`packages/a/src/named.ts:2: nothing in packages/*/src uses "other"; ${ADVICE}`]);
  });

  test("a folder in packages/ without a package.json is no package", (t) => {
    assert.deepEqual(leftovers(t, { "packages/gone/dist/index.js": "", "packages/gone/src/index.ts": "" }), []);
  });

  test("the command fails on a leftover, and reads new files but not ignored or deleted ones", (t) => {
    const dead = "[a](gone.md)\n";
    const root = folder(t, { ".gitignore": "runs/\n", "runs/log.md": dead, "deleted.md": dead, "tracked.md": dead, "new.md": dead });
    // In a git hook GIT_DIR names the real repository, and these commands would change that one.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
    execFileSync("git", ["init", "-q"], { cwd: root, env });
    execFileSync("git", ["add", "tracked.md", "deleted.md"], { cwd: root, env, stdio: "ignore" });
    fs.rmSync(path.join(root, "deleted.md"));
    const run = () => spawnSync(process.execPath, [SCRIPT], { cwd: root, env, encoding: "utf8" });
    const failed = run();
    assert.deepEqual(
      failed.stderr.split("\n").slice(0, 2).sort(),
      ["new.md", "tracked.md"].map((f) => `${f}:1: link to gone.md, which does not exist`),
    );
    assert.match(failed.stderr, /\n2 leftovers\./);
    assert.equal(failed.status, 1);
    for (const f of ["new.md", "tracked.md"]) fs.rmSync(path.join(root, f));
    assert.equal(run().status, 0);
  });

  test("a file over the limit, and one exactly at it", (t) => {
    const at = (n) => leftovers(t, { "packages/a/src/types.ts": lines(n) });
    assert.deepEqual(at(MAX_LINES), []);
    assert.match(at(MAX_LINES + 1).join(), /types\.ts: 601 lines, the limit is 600/);
  });

  test("a file that was longer may shrink but not grow; a note says when its number can go down", (t) => {
    const [name, max] = Object.entries(LONGER)[0];
    const [dir, file] = name.split("/src/");
    const main = JSON.stringify({ main: `dist/${file.replace(/ts$/, "js")}` });
    const at = (n) => check(t, { [`${dir}/package.json`]: main, [name]: lines(n) });
    assert.deepEqual(at(max), { problems: [], notes: [] });
    assert.match(at(max + 1).problems.join(), new RegExp(`the limit is ${max}`));
    assert.deepEqual(at(max - 50), { problems: [], notes: [] });
    assert.deepEqual(at(max - 51).problems, []);
    assert.match(at(max - 51).notes.join(), /its number in .* can go down/);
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

  test("docs: code that looks like a link is not one, and a line after it still counts", (t) => {
    const text = [
      "`handlers[name](event)` and ``a ` [b](event)``, `wrapped",
      "code[name](event)` [a](gone1.md)",
      "````js",
      "handlers[name](event);",
      "```",
      "handlers[name](event);",
      "````",
      "[`code`](gone2.md)",
      "- ~~~",
      "  handlers[name](event);",
      "  ~~~",
      "a lone ` here",
      "",
      "[a](gone3.md) and another `",
    ].join("\n");
    assert.deepEqual(leftovers(t, { "README.md": text }), [
      "README.md:2: link to gone1.md, which does not exist",
      "README.md:8: link to gone2.md, which does not exist",
      "README.md:14: link to gone3.md, which does not exist",
    ]);
  });

  test("docs: links with spaces, brackets, a title, an anchor or a query, and to a folder", (t) => {
    const links = "[a](my%20file.md) [b](<my file.md>) [c](<my file.md#top>) [d](f(1).md) [e](50%.md) [f](packages/a/) [g](README.md?plain=1#L1)";
    const files = { "my file.md": "", "f(1).md": "", "50%.md": "" };
    assert.deepEqual(leftovers(t, { ...files, "README.md": `${links} [h](README.md "title") [i](.)\n` }), []);
    assert.deepEqual(leftovers(t, { "README.md": "[a](my%20file.md) [b](<my file.md>)\n" }), [
      "README.md:1: link to my%20file.md, which does not exist",
      "README.md:1: link to my file.md, which does not exist",
    ]);
  });

  test("docs: a path in a package's docs may start at that package", (t) => {
    const files = { "packages/a/test/x.test.mjs": "", "packages/a/README.md": "`test/x.test.mjs` `packages/a/src/used.ts` `test/gone.mjs`\n" };
    assert.deepEqual(leftovers(t, { ...files, "README.md": "`test/x.test.mjs`\n" }), [
      "packages/a/README.md:1: test/gone.mjs does not exist",
      "README.md:1: test/x.test.mjs does not exist",
    ]);
  });

  test("AGENTS.md stays short", (t) => assert.match(leftovers(t, { "AGENTS.md": "x".repeat(10_001) }).join(), /AGENTS\.md: 10001 characters/));

  test("exports are read from every kind of declaration", () => {
    const { exported } = readSource(
      "export const a = 1, b = 2;\nexport async function c() {}\nexport type D = 1;\nexport class E {}\nconst f = 1;\nexport default function g() {}\n",
    );
    assert.deepEqual(
      exported.map((e) => `${e.name}:${e.line}`),
      ["a:1", "b:1", "c:2", "D:3", "E:4"],
    );
  });
});

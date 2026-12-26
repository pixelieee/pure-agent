import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkDeps, importsOf, parseRule } from "../scripts/check-deps.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/check-deps.mjs", import.meta.url));
const RULE = `# Architecture

## Dependency rule

| Package | May import |
|---|---|
| \`ai\` | nothing of ours |
| \`core\` | \`ai\` |
| \`team\`, \`bench\` | \`core\`, \`ai\` |

## Next section

| \`x\` | \`y\` |
`;

/** A throwaway repo made of `files` ({ relative path: text }), with the rule above unless one is given. */
function repo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "check-deps-"));
  for (const [name, text] of Object.entries({ "ARCHITECTURE.md": RULE, ...files })) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return root;
}

describe("check-deps", () => {
  test("reads the table from ARCHITECTURE.md, and only that table", () => {
    assert.deepEqual(parseRule(RULE), { ai: [], core: ["ai"], team: ["core", "ai"], bench: ["core", "ai"] });
    assert.throws(() => parseRule("# nothing here\n"), /no "## Dependency rule" section/);
  });

  test("finds static, re-exported, side-effect, multi-line and dynamic imports, not comments", () => {
    const text = [
      'import fs from "node:fs";',
      "import {",
      "  a,",
      '} from "@pure-agent/ai";',
      'export { b } from "./b.js";',
      'import "./side.js";',
      'let t: typeof import("@pure-agent/core");',
      '// import x from "@pure-agent/tui";',
      ' * import y from "@pure-agent/tui";',
      "const s = \"import z from '@pure-agent/tui'\";",
    ].join("\n");
    assert.deepEqual(importsOf(text), [
      { spec: "node:fs", line: 1 },
      { spec: "@pure-agent/ai", line: 4 },
      { spec: "./b.js", line: 5 },
      { spec: "./side.js", line: 6 },
      { spec: "@pure-agent/core", line: 7 },
    ]);
  });

  test("comments inside an import hide nothing, whatever they hold", () => {
    const text = [
      "import {",
      '  a, // first; it\'s from "./comment.js"',
      "  /* second; */ b,",
      '} from "@pure-agent/tui";',
      'import /* why; */ "./side.js";',
      'const c = import(/* lazy; */ "./lazy.js", { with: { type: "json" } });',
      'export const url = "https://example.com/*";',
      "export { d } from // note",
      '  "./d.js";',
      "/* end */",
      'import { "a-b" as e } from "./e.js";',
      "export { f as 'c-d' } from './f.js';",
    ].join("\n");
    assert.deepEqual(importsOf(text), [
      { spec: "@pure-agent/tui", line: 4 },
      { spec: "./side.js", line: 5 },
      { spec: "./lazy.js", line: 6 },
      { spec: "./d.js", line: 9 },
      { spec: "./e.js", line: 11 },
      { spec: "./f.js", line: 12 },
    ]);
  });

  test("many comments after an export take no longer than their length", () => {
    // With a pattern that can match a comment in two ways, 40 of them take hours.
    const members = Array.from({ length: 2000 }, (_, i) => `  /** Member ${i}. */\n  // note\n  M${i} = ${i},\n`).join("");
    assert.deepEqual(importsOf(`export enum E {\n${members}}\n;import "./last.js";\nimport "./next.js";\n`), [{ spec: "./next.js", line: 6004 }]);
  });

  test("allows what the table allows", () => {
    const root = repo({
      "packages/ai/src/index.ts": 'import Anthropic from "@anthropic-ai/sdk";\nexport * from "./types.js";\n',
      "packages/core/src/agent.ts": 'import { x } from "@pure-agent/ai";\nimport { y } from "../src/log.js";\n',
      "packages/team/src/index.ts": 'import type { Agent } from "@pure-agent/core";\nimport { z } from "@pure-agent/ai";\n',
    });
    try {
      assert.deepEqual(checkDeps(root), []);
      const r = spawnSync(process.execPath, [SCRIPT], { cwd: root, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("fails on an upward import, a deep import, a relative path into another package, and a package not in the table", () => {
    const root = repo({
      "packages/ai/src/a.ts": 'import { Agent } from "@pure-agent/core";\n',
      "packages/core/src/b.ts": '\nimport { send } from "@pure-agent/ai/dist/providers/http.js";\n',
      "packages/core/src/sub/c.ts": 'export { t } from "../../../ai/src/types.js";\n',
      "packages/team/src/d.ts": 'const m = await import("@pure-agent/team");\n',
      "packages/extra/src/e.ts": "export {};\n",
    });
    try {
      const problems = checkDeps(root);
      assert.equal(problems.length, 5, problems.join("\n"));
      assert.match(problems[0], /^packages\/ai\/src\/a\.ts:1: ai may not import @pure-agent\/core \(allowed: nothing of ours\)/);
      assert.match(problems[1], /^packages\/core\/src\/b\.ts:2: .* reaches inside @pure-agent\/ai/);
      assert.match(problems[2], /^packages\/core\/src\/sub\/c\.ts:1: .* leaves packages\/core/);
      assert.match(problems[3], /^packages\/extra: not in the dependency rule table/);
      assert.match(problems[4], /^packages\/team\/src\/d\.ts:1: .* imports its own package/);
      const r = spawnSync(process.execPath, [SCRIPT], { cwd: root, encoding: "utf8" });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /5 imports break the dependency rule/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("this repository follows the rule", () => {
    assert.deepEqual(checkDeps(fileURLToPath(new URL("..", import.meta.url))), []);
  });
});

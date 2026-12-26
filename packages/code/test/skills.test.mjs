import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { decodeText, loadSkills, parseFrontmatter } from "../dist/config/skills.js";
import { parseLine } from "../dist/commands/parse.js";

const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-skills-")));
const skill = (dir, front, body = "Body.") => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\n${front}\n---\n${body}\n`);
};

describe("SKILL.md parsing", () => {
  test("quoted values, folded and literal blocks, nested maps skipped; UTF-16 and CRLF decoded", () => {
    const fm = parseFrontmatter(
      "---\nname: \"pdf-tools\"\ndescription: >\n  Work with PDFs:\n  fill forms.\nmetadata:\n  author: me\nlicense: 'MIT'\nnotes: |\n  a\n  b\n---\nbody",
    );
    assert.deepEqual(fm, { name: "pdf-tools", description: "Work with PDFs: fill forms.", metadata: "", license: "MIT", notes: "a\nb" });
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("---\r\nname: x\r\n---\r\n", "utf16le")]);
    assert.equal(decodeText(utf16), "---\nname: x\n---\n");
    assert.equal(parseFrontmatter("no frontmatter"), null);
    const long = parseFrontmatter(
      "---\ndescription: # why\n\n  Starts here # a comment\n  and: goes on\nname: a\n  b: c\ndisable-model-invocation: true\n  x: y\nmetadata:\n  - x\n---\n",
    );
    assert.deepEqual(
      long,
      { description: "Starts here and: goes on", name: "a", "disable-model-invocation": "true", metadata: "" },
      "over several lines",
    );
    const quoted = (d) => parseFrontmatter(`---\ndescription: ${d}\n---\n`).description;
    assert.equal(quoted('"Fix issue #12\n  and #13" # a comment'), "Fix issue #12 and #13");
    assert.equal(quoted("'It''s #1'"), "It's #1");
    assert.equal(quoted("C#, F# and # a comment"), "C#, F# and");
  });
});

describe("loadSkills()", () => {
  test("project roots up to the repository root win over the user's; clashes, bad skills and unknown keys are reported", () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, ".git"));
    const cwd = path.join(root, "pkg");
    const home = tmp();
    const userHome = tmp();
    skill(path.join(cwd, ".agents", "skills", "deploy"), "name: deploy\ndescription: pkg deploy\nallowed-tools: Bash");
    skill(path.join(root, ".agents", "skills", "group", "deploy"), "name: deploy\ndescription: root deploy");
    skill(path.join(root, ".agents", "skills", "lint"), "name: lint\ndescription: Lint it\ncolour: red\ndisable-model-invocation: true");
    skill(path.join(root, ".agents", "skills", "nodesc"), "name: nodesc");
    skill(path.join(root, ".agents", "skills", "node_modules", "hidden"), "name: hidden\ndescription: no");
    skill(path.join(home, "skills", "mine"), "name: mine\ndescription: Mine");
    skill(path.join(userHome, ".agents", "skills", "lint"), "name: lint\ndescription: user lint");
    const extra = tmp();
    skill(path.join(extra, "claude-one"), "name: claude-one\ndescription: From a path");
    const r = loadSkills({ cwd, home, userHome, paths: [extra, path.join(extra, "gone")] });
    assert.deepEqual(
      r.skills.map((s) => [s.name, s.scope, s.description, s.modelInvocable]),
      [
        ["deploy", "project", "pkg deploy", true],
        ["lint", "project", "Lint it", false],
        ["mine", "user", "Mine", true],
        ["claude-one", "path", "From a path", true],
      ],
    );
    const d = r.diagnostics.join("\n");
    assert.match(d, /allowed-tools is not honoured/);
    assert.match(d, /"deploy" is also in .*pkg/);
    assert.match(d, /unknown key "colour"/);
    assert.match(d, /nodesc.*no description, skipped/);
    assert.match(d, /skills\.paths: there is no .*gone/);
    assert.match(d, /"lint" is also in/);
    assert.doesNotMatch(d, /hidden/);
  });
});

describe("/skill:name", () => {
  test("is sent as a prompt, not an unknown command", () => {
    assert.deepEqual(parseLine("/skill:deploy to staging"), { kind: "prompt", text: "/skill:deploy to staging" });
  });
});

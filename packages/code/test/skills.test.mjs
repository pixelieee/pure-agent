import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { decodeText, loadSkills, parseFrontmatter, readSkill } from "../dist/config/skills.js";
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
      "---\ndescription: # why\n\n  Starts here # a comment\n  and: goes on\nname: a\ndisable-model-invocation: true\nnested:\n  b: c\nmetadata:\n  - x\n---\n",
    );
    assert.deepEqual(
      long,
      { description: "Starts here and: goes on", name: "a", "disable-model-invocation": "true", nested: "", metadata: "" },
      "over several lines",
    );
    const quoted = (d) => parseFrontmatter(`---\ndescription: ${d}\n---\n`).description;
    assert.equal(quoted('"Fix issue #12\n  and #13" # a comment'), "Fix issue #12 and #13");
    assert.equal(quoted("'It''s #1'"), "It's #1");
    assert.equal(quoted("C#, F# and # a comment"), "C#, F# and");
  });

  test("double-quoted escapes, malformed quotes, and comment-prefixed quoted values (#406)", () => {
    const val = (v) => parseFrontmatter(`---\ndescription: ${v}\n---\n`).description;
    assert.equal(val('"a\\tb\\nc\\\\d\\/e\\"f\\r\\b\\f\\u00e9\\uD83D\\uDE00"'), 'a\tb\nc\\d/e"f\r\b\fé😀');
    assert.equal(val('"C:\\\\dir\\\\"'), "C:\\dir\\");
    assert.equal(val('"C:\\\\dir\\\\" # comment'), "C:\\dir\\");
    assert.equal(val('"say \\\\\\"hi\\\\\\""'), 'say \\"hi\\"');
    assert.equal(val('""'), "");
    assert.equal(val("''"), "");
    assert.equal(val("''''"), "'");
    assert.equal(val("'C:\\dir\\n\\t'"), "C:\\dir\\n\\t");
    // Invalid JSON escape falls back to replacing \" and \n without throwing.
    assert.equal(val('"bad \\x escape"'), "bad \\x escape");
    assert.equal(val('"C:\\users\\bob"'), "C:\\users\\bob");
    assert.equal(val('"match \\d and say \\"hi\\""'), 'match \\d and say "hi"');
    assert.equal(val('"line1\\nline2 \\d \\"ok\\""'), 'line1\nline2 \\d "ok"');
    // Unquoted text containing quotes or unterminated quotes is not corrupted.
    assert.equal(val('"foo" and "bar"'), '"foo" and "bar"');
    assert.equal(val("'a' or 'b'"), "'a' or 'b'");
    assert.equal(val('"unterminated'), '"unterminated');
    assert.equal(val('"'), '"');
    assert.equal(val('# note\n  "Fix #12\n  and #13" # tail'), "Fix #12 and #13");
  });

  test("indented multiline continuations work on all keys while nested maps and lists are skipped (#406)", () => {
    const fm = parseFrontmatter(
      [
        "---",
        "name:",
        "  my-skill",
        "compatibility: Requires Node 20+",
        "  and git",
        'license: "Apache',
        '  2.0" # spdx',
        "metadata: # note",
        "  # inner comment",
        "  author: me",
        "  version: 1",
        "extra:",
        "  - a",
        "  - b",
        "description: >-",
        "  One",
        "  two.",
        "---",
      ].join("\n"),
    );
    assert.deepEqual(fm, {
      name: "my-skill",
      compatibility: "Requires Node 20+ and git",
      license: "Apache 2.0",
      metadata: "",
      extra: "",
      description: "One two.",
    });
  });

  test("shared contract cases aligned with pure-studio (#406)", () => {
    assert.deepEqual(parseFrontmatter('---\nname: notes\ndescription: "Say \\"hi\\": always"\n---\nDo it.\n'), {
      name: "notes",
      description: 'Say "hi": always',
    });
    assert.deepEqual(parseFrontmatter("---\r\nname: 'it''s'\r\ndescription: >-\r\n  One\r\n  two.\r\nlicense: MIT\r\n---\r\nText"), {
      name: "it's",
      description: "One two.",
      license: "MIT",
    });
    assert.deepEqual(parseFrontmatter('\uFEFF---\r\nname: bom-skill\r\ndescription: "Path C:\\\\dir\\\\file"\r\n---\r\nBody'), {
      name: "bom-skill",
      description: "Path C:\\dir\\file",
    });
    assert.equal(parseFrontmatter("No head"), null);
  });

  test("code-specific frontmatter boundaries, extensions, and nested-key limits (#406)", () => {
    // Trailing spaces on the opening fence are rejected so body strippers never leak frontmatter into prompts.
    const paddedOpen = "--- \nname: audit\ndescription: inspect\n---\nRun.\n";
    assert.equal(parseFrontmatter(paddedOpen), null);
    const paddedDir = tmp();
    fs.writeFileSync(path.join(paddedDir, "SKILL.md"), paddedOpen);
    const paddedRes = readSkill(paddedDir, "project");
    assert.equal(paddedRes.skill, undefined);
    assert.match(paddedRes.diagnostics.join("\n"), /no frontmatter/);

    // Empty frontmatter stops at the first closing fence and never crosses into a later Markdown rule.
    const emptyWithRule = "---\n---\ndescription: from-body\n---\nRun.\n";
    assert.deepEqual(parseFrontmatter(emptyWithRule), {});
    const emptyDir = tmp();
    fs.writeFileSync(path.join(emptyDir, "SKILL.md"), emptyWithRule);
    const emptyRes = readSkill(emptyDir, "project");
    assert.equal(emptyRes.skill, undefined);
    assert.match(emptyRes.diagnostics.join("\n"), /no description, skipped/);

    assert.deepEqual(parseFrontmatter("---\n---"), {});
    assert.deepEqual(parseFrontmatter("---\n---\nBody"), {});
    assert.equal(parseFrontmatter("---\nname: x\n"), null);

    // Local extensions: block scalar header comments, preserved tabs, comment-only indented blocks, simple nested key boundary.
    assert.deepEqual(parseFrontmatter("---\ndescription: >- # folded\n  One\n  two.\nnotes: |- # literal\n  a # keep\n  b\n---\n"), {
      description: "One two.",
      notes: "a # keep\nb",
    });
    assert.deepEqual(parseFrontmatter('\uFEFF---\r\nname: tabs\r\ndescription: "Has \\t tab"\r\n---\r\n'), {
      name: "tabs",
      description: "Has \t tab",
    });
    assert.deepEqual(parseFrontmatter("---\ndescription: ok\nmetadata:\n  # note\n---\n"), {
      description: "ok",
      metadata: "",
    });
    assert.deepEqual(parseFrontmatter('---\nquoted:\n  "author": me\ndotted:\n  author.name: me\nsimple:\n  author: me\n---\n'), {
      quoted: '"author": me',
      dotted: "author.name: me",
      simple: "",
    });
  });

  test("multiline invocation flags and column-0 comments fail closed on invalid booleans (#406)", () => {
    const commentDir = tmp();
    skill(commentDir, "description: inspect\ndisable-model-invocation:\n# comment\n  true\n# trailing comment\nuser-invocable: false", "Run.");
    const commentRes = readSkill(commentDir, "project");
    assert.equal(commentRes.diagnostics.length, 0);
    assert.equal(commentRes.skill?.modelInvocable, false);
    assert.equal(commentRes.skill?.userInvocable, false);

    // Ambiguous/malformed boolean flags (including previously tested `true\n  x: y`) must fail closed, never silently expose to the model.
    const badModelDir = tmp();
    skill(badModelDir, "description: inspect\ndisable-model-invocation: true\n  x: y", "Run.");
    const badModelRes = readSkill(badModelDir, "project");
    assert.equal(badModelRes.skill, undefined);
    assert.match(badModelRes.diagnostics.join("\n"), /bad disable-model-invocation "true x: y", skipped/);

    for (const bad of ["maybe", "1", "y", "null", ""]) {
      const badUserDir = tmp();
      skill(badUserDir, `description: inspect\nuser-invocable: ${bad}`, "Run.");
      const badUserRes = readSkill(badUserDir, "project");
      assert.equal(badUserRes.skill, undefined);
      assert.match(badUserRes.diagnostics.join("\n"), new RegExp(`bad user-invocable "${bad}", skipped`));
    }

    for (const [raw, expected] of [
      ["YES", true],
      ["no", false],
      ["On", true],
      ["OFF", false],
    ]) {
      const flagDir = tmp();
      skill(flagDir, `description: inspect\ndisable-model-invocation: ${raw}`, "Run.");
      const flagRes = readSkill(flagDir, "project");
      assert.equal(flagRes.diagnostics.length, 0);
      assert.equal(flagRes.skill?.modelInvocable, !expected);
    }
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

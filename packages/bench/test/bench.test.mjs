import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { loadCase, loadCases, parseToml, renderReport, runCases } from "@pure-agent/bench";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pure-test-")));
const cli = path.join(root, "packages/bench/dist/cli.js");
const model = { model: "claude-opus-5-5", effort: "high" };

/** A case folder in a temp dir. */
function makeCase(files) {
  const dir = path.join(tmp(), "case");
  for (const [name, content] of Object.entries({ "instruction.md": "Do the thing.", ...files })) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

describe("bench", () => {
  test("toml: tables, arrays of tables, dotted headers, comments", () => {
    const t = parseToml(`schema_version = "1.3"
artifacts = ["/logs/artifacts/model.patch"]
[task]
name = "datacurve/x"
authors = []
[verifier]
timeout_sec = 1800.0

[verifier.environment]
cpus = 2

[[verifier.collect]]
command = "cd /app && git diff --binary abc HEAD > /logs/artifacts/model.patch"
timeout_sec = 300.0

[environment]
docker_image = "public.ecr.aws/x/y:z-v1.1"   # comment
tags = [
  "a", # first
  "b",
]
`);
    assert.equal(t.task.name, "datacurve/x");
    assert.deepEqual(t.task.authors, []);
    assert.deepEqual(t.artifacts, ["/logs/artifacts/model.patch"]);
    assert.equal(t.verifier.timeout_sec, 1800);
    assert.equal(t.verifier.environment.cpus, 2);
    assert.equal(t.verifier.collect[0].timeout_sec, 300);
    assert.match(t.verifier.collect[0].command, /git diff --binary/);
    assert.equal(t.environment.docker_image, "public.ecr.aws/x/y:z-v1.1");
    assert.deepEqual(t.environment.tags, ["a", "b"]);
  });

  test("toml: strings, escapes, multi-line, inline tables, errors", () => {
    const t = parseToml(`a = 'lit\\n'\nb = "esc\\t\\"q\\""\nc = """\nline1\nline2"""\nd = { x = 1, y = "two" }\ne.f = true\n`);
    assert.equal(t.a, "lit\\n");
    assert.equal(t.b, 'esc\t"q"');
    assert.equal(t.c, "line1\nline2");
    assert.deepEqual({ ...t.d }, { x: 1, y: "two" }); // tables have a null prototype
    assert.equal(t.e.f, true);
    assert.throws(() => parseToml("just words\nx = 1\n"), /^Error: line 1, column \d+:/);
    assert.throws(() => parseToml('x = "open\n'), /^Error: line 1/);
    assert.throws(() => parseToml("x = nope\n"), /^Error: line 1/);
  });

  test("toml: malformed input is an error with its line, never silently dropped", () => {
    assert.throws(() => parseToml('ok = 1\na = "x" b = 2\n'), /^Error: line 2, column \d+:/);
    assert.throws(() => parseToml("[[a]\nx = 1\n"), /^Error: line 1/);
    assert.throws(() => parseToml("[a]]\nx = 1\n"), /^Error: line 1/);
    assert.throws(() => parseToml("x = 1\n[t]\ny = { z = 1 } extra\n"), /^Error: line 3/);
    // commas inside strings belong to the string, not the inline table
    assert.deepEqual({ ...parseToml('d = { x = "a,b", y = "}" }\n').d }, { x: "a,b", y: "}" });
  });

  test("toml: __proto__, constructor and prototype keys stay data and never reach Object.prototype", () => {
    try {
      const t = parseToml("[__proto__]\npassSecrets = true\n[constructor.prototype]\npolluted = 1\n[a]\n__proto__ = { passSecrets = true }\n");
      // biome-ignore lint/suspicious/noProto: the test is that a [__proto__] table stays an own key
      assert.equal(t.__proto__.passSecrets, true);
      const dir = makeCase({ "case.toml": "[__proto__]\npassSecrets = true\n[environment.__proto__]\npassSecrets = true\n" });
      assert.deepEqual(loadCase(dir).passSecrets, []);
      assert.equal({}.passSecrets, undefined);
      assert.equal({}.polluted, undefined);
    } finally {
      delete Object.prototype.passSecrets;
      delete Object.prototype.polluted;
    }
  });

  test("the example cases load", () => {
    const cases = loadCases(path.join(root, "packages/bench/cases"));
    assert.deepEqual(
      cases.map((c) => c.name),
      ["fix-the-bug", "pelican"],
    );
    const pelican = cases.find((c) => c.name === "pelican");
    assert.deepEqual(pelican.artifacts, ["pelican.svg"]);
    assert.deepEqual(pelican.tools, ["read", "write", "edit"]);
    assert.deepEqual(
      pelican.graders.map((g) => g.type),
      ["command", "human"],
    );
    assert.deepEqual(
      loadCases(path.join(root, "packages/bench/cases"), /pel/).map((c) => c.name),
      ["pelican"],
    );
  });

  test("case.toml mistakes are refused when loading, before any model call", () => {
    assert.throws(() => loadCase(makeCase({ "case.toml": '[[grade]]\ntype = "comand"\nrun = "true"\n' })), /unknown grader type "comand"/);
    assert.throws(() => loadCase(makeCase({ "case.toml": '[[grade]]\ntype = "llm"\n' })), /llm grader needs rubric/);
    assert.throws(() => loadCase(makeCase({ "case.toml": "[[grade]]\nrun = 1\n" })), /command grader needs run/);
    assert.throws(() => loadCase(makeCase({ "case.toml": 'artifacts = ["../escape.txt"]\n' })), /relative path inside the workspace/);
    assert.throws(() => loadCase(makeCase({ "case.toml": "not toml\n" })), /case\.toml: line 1, column \d+:/);
    assert.throws(() => loadCase(makeCase({ "case.toml": '[environment]\npass_secrets = "GH_TOKEN"\n' })), /pass_secrets must be a list/);
    assert.throws(() => loadCase(tmp()), /missing instruction\.md/);
  });

  test("cases end to end: agent fixes the bug, hidden grader passes, report shows the SVG", async () => {
    const client = fakeClient((n, p) => {
      const task = JSON.stringify(p.messages[0].content);
      if (p.messages.length > 1) return { content: [text("done")] };
      if (task.includes("pelican"))
        return {
          stop_reason: "tool_use",
          content: [toolUse("p" + n, "write", { path: "pelican.svg", content: '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>' })],
        };
      return {
        stop_reason: "tool_use",
        content: [
          toolUse("e" + n, "edit", { path: "stats.js", edits: [{ old_text: "[...values].sort()", new_text: "[...values].sort((a, b) => a - b)" }] }),
        ],
      };
    });
    const out = tmp();
    const results = await runCases(loadCases(path.join(root, "packages/bench/cases")), { models: [model], outDir: out, client });
    const bug = results.find((r) => r.task === "fix-the-bug");
    assert.equal(bug.error, undefined, bug.error);
    assert.equal(bug.score, 1, bug.note);
    assert.equal(bug.turns, 2);
    const pel = results.find((r) => r.task === "pelican");
    assert.equal(pel.score, 1, pel.note);
    assert.equal(pel.passed, true);
    assert.match(pel.note, /human: Is it recognisably a pelican/);
    assert.equal(pel.artifacts[0].path, "pelican.svg");
    assert.ok(fs.existsSync(path.join(pel.dir, "artifacts", "pelican.svg")));
    const html = fs.readFileSync(path.join(out, "report.html"), "utf8");
    assert.match(html, /data:image\/svg\+xml;base64,/);
    assert.match(html, /href="trials\/fix-the-bug\/claude-opus-5-5-high\/1\/log.jsonl"/);
    assert.ok(fs.existsSync(path.join(bug.dir, "log.jsonl")));
    assert.equal(JSON.parse(fs.readFileSync(path.join(out, "results.json"), "utf8")).length, 2);
    // the original workspace is untouched
    assert.match(fs.readFileSync(path.join(root, "packages/bench/cases/fix-the-bug/workspace/stats.js"), "utf8"), /\.sort\(\);/);
  });

  test("a case gets a credential only if it asks for it and the user allows it", async () => {
    process.env.PURE_BENCH_TEST_TOKEN = "v";
    process.env.PURE_BENCH_OTHER_TOKEN = "w";
    try {
      // A TOML basic string: \" is a quote for the shell.
      const check = String.raw`node -e \"process.exit(process.env.PURE_BENCH_TEST_TOKEN === 'v' && !process.env.PURE_BENCH_OTHER_TOKEN ? 0 : 1)\"`;
      const named = makeCase({ "case.toml": `[environment]\npass_secrets = ["PURE_BENCH_TEST_TOKEN"]\n[[grade]]\nrun = "${check}"\n` });
      const unnamed = makeCase({ "case.toml": `[[grade]]\nrun = "${check}"\n` });
      const client = fakeClient(() => ({ content: [text("ok")] }));
      const logs = [];
      const asked = await runCases([loadCase(named)], { models: [model], outDir: tmp(), client, log: (l) => logs.push(l) });
      const allowed = await runCases([loadCase(named)], { models: [model], outDir: tmp(), client, passSecrets: ["PURE_BENCH_TEST_TOKEN"] });
      const unasked = await runCases([loadCase(unnamed)], { models: [model], outDir: tmp(), client, passSecrets: ["PURE_BENCH_TEST_TOKEN"] });
      // The case file alone can't get a secret: it is withheld, with a warning naming it.
      assert.equal(asked[0].score, 0, asked[0].note);
      assert.match(asked[0].note, /asks for PURE_BENCH_TEST_TOKEN; withheld \(allow with --pass-secret NAME\)/);
      assert.ok(logs.some((l) => /^! .*PURE_BENCH_TEST_TOKEN; withheld/.test(l)));
      assert.equal(allowed[0].score, 1, allowed[0].note);
      assert.equal(unasked[0].score, 0, unasked[0].note);
    } finally {
      delete process.env.PURE_BENCH_TEST_TOKEN;
      delete process.env.PURE_BENCH_OTHER_TOKEN;
    }
  });

  test("a failing command grader scores 0 and keeps the output", async () => {
    const dir = makeCase({ "case.toml": '[[grade]]\nrun = "node -e \\"console.log(\'nope\'); process.exit(3)\\""\n' });
    const results = await runCases([loadCase(dir)], { models: [model], outDir: tmp(), client: fakeClient(() => ({ content: [text("ok")] })) });
    assert.equal(results[0].score, 0);
    assert.equal(results[0].passed, false);
    // Any non-zero exit (Windows PowerShell 5.1 reports a native failure as 1).
    assert.match(results[0].note, /→ exit [1-9]\d*\nnope/);
  });

  test("an llm grader uses the given client, weights scores, and reads the named files", async () => {
    const dir = makeCase({
      "workspace/answer.txt": "forty-two",
      "case.toml":
        '[[grade]]\ntype = "llm"\nrubric = "Is it 42?"\nfiles = ["answer.txt", "missing.txt"]\nweight = 3\n\n[[grade]]\nrun = "node -e \\"process.exit(0)\\""\n',
    });
    const client = fakeClient(() => ({ content: [text("ok")] }));
    const graded = [];
    client.messages.create = async (params) => (graded.push(params), { content: [text("Close enough.\nSCORE: 0.5")] });
    const [r] = await runCases([loadCase(dir)], { models: [model], outDir: tmp(), client });
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.score, (0.5 * 3 + 1) / 4);
    assert.equal(r.passed, false);
    assert.equal(graded.length, 1);
    assert.equal(graded[0].model, "claude-opus-5-5");
    assert.match(graded[0].messages[0].content, /<rubric>\nIs it 42\?\n<\/rubric>/);
    assert.match(graded[0].messages[0].content, /<file path="answer.txt">\nforty-two\n<\/file>/);
    assert.match(graded[0].messages[0].content, /<file path="missing.txt">\(missing\)<\/file>/);
  });

  test("errors stay inside the trial: unknown tool, sandbox image, model failure", async () => {
    const client = fakeClient(() => {
      throw Object.assign(new Error("overloaded"), { status: 529 });
    });
    const cases = [
      { ...loadCase(makeCase({})), name: "a-tool", tools: ["nope"] },
      { ...loadCase(makeCase({})), name: "b-image", image: "ubuntu:24.04" },
      { ...loadCase(makeCase({})), name: "c-model" },
    ];
    const out = tmp();
    // A sandbox that fails to start, as Docker does when it is missing (never the real one in tests).
    const sandbox = { start: async (image) => Promise.reject(new Error(`docker run ${image} failed: no daemon`)), build: async () => {} };
    const rs = await runCases(cases, { models: [model], outDir: out, client, sandbox });
    assert.match(rs[0].error, /unknown tool nope/);
    assert.match(rs[1].error, /docker run ubuntu:24.04 failed: no daemon/);
    assert.match(rs[2].error, /API error 529: overloaded/);
    assert.ok(rs.every((r) => r.score === null && fs.existsSync(path.join(r.dir, "result.json"))));
    assert.match(fs.readFileSync(path.join(out, "report.html"), "utf8"), /API error 529/);
  });

  test("report: links are relative to the report and content is escaped", () => {
    const base = {
      bench: "cases",
      model: "m",
      effort: "high",
      trial: 1,
      stopReason: "end_turn",
      turns: 1,
      usage: { inputTokens: 0, outputTokens: 7, cacheReadTokens: 0, cacheWriteTokens: 0 },
      durationMs: 0,
      passed: true,
      score: 1,
      artifacts: [],
    };
    const html = renderReport(
      [{ ...base, task: "<t>", final: "<script>x</script>", dir: path.join("out", "trials", "t", "1") }],
      path.resolve("out"),
    );
    assert.match(html, /href="trials\/t\/1\/log.jsonl"/);
    assert.match(html, /&lt;script&gt;x&lt;\/script&gt;/);
    assert.doesNotMatch(html, /<t>|<script>x/);
  });

  test("pure-bench: --help, and bad arguments fail before any model call", () => {
    const run = (...args) => spawnSync(process.execPath, [cli, ...args], { windowsHide: true, encoding: "utf8" });
    const help = run("--help");
    assert.equal(help.status, 0);
    assert.match(help.stdout, /pure-bench cases <dir>/);
    assert.match(run("cases", "x", "--trials", "0").stderr, /--trials must be a positive integer/);
    assert.match(run("cases", "x", "-m", "m:fast").stderr, /effort must be one of/);
    assert.match(run("cases", "x", "-f", "(").stderr, /--filter/);
    assert.match(run("cases", tmp()).stderr, /no cases in/);
    assert.equal(run("nope").status, 2);
  });
});

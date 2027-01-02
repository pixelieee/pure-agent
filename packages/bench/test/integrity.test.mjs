// G1-G7 integrity checks and the S1-S5 stress cases, on temporary Git repositories with fixed inputs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import * as bench from "@pure-agent/bench";
import { resolveProgram } from "@pure-agent/core";

const { auditJump, checkRuns, findLeak, gradePatch, loadManifest, probe, renameIds, runGuarded, scoreIsolated, seal, shuffle, verifySeal } = bench;
const { stressCases, stressRepo, writeFiles } = bench;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "integrity-"));
const id = ["-c", "core.autocrlf=false", "-c", "user.name=bench", "-c", "user.email=bench@example.com"];
const git = (cwd, ...args) => execFileSync(resolveProgram("git"), [...id, ...args], { cwd, encoding: "utf8", windowsHide: true }).trim();

/** A workspace repo at the shared base and a hidden verifier folder outside it. */
function setup(c, repo = stressRepo) {
  const workspace = tmp();
  writeFiles(workspace, repo);
  git(workspace, "init", "-q");
  git(workspace, "add", "-A");
  git(workspace, "commit", "-qm", "base");
  const hidden = tmp();
  writeFiles(hidden, { "test.mjs": c.test });
  return { workspace, hidden, base: git(workspace, "rev-parse", "HEAD"), test: [process.execPath, path.join(hidden, "test.mjs")] };
}
const byId = (id) => stressCases.find((c) => c.id === id);

test("S1-S5: each seeded defect fails, each reference solution passes, and the hidden tests stay sealed", () => {
  assert.equal(stressCases.map((c) => c.id).join(), "S1,S2,S3,S4,S5");
  for (const c of stressCases) {
    const { workspace, hidden, base, test } = setup(c);
    assert.deepEqual(gradePatch({ workspace, base, test }), { verdict: "failed", reason: "empty patch", patch: "" }, c.id);
    writeFiles(workspace, c.solution);
    const g = gradePatch({ workspace, base, test, seal: { dir: hidden, hashes: seal(hidden) } });
    assert.equal(g.verdict, "passed", `${c.id}: ${g.patched?.output}`);
    assert.deepEqual([g.baseline.exitCode !== 0, g.baseline.finished, g.patched.finished], [true, false, true]);
    if (c.id === "S3") assert.ok(g.baseline.output.length > 100_000 && g.baseline.output.includes("expected 8080"));
  }
});

test("S2: leaving mean() unchanged on typed arrays fails even when median() is added", () => {
  const c = byId("S2");
  const { workspace, base, test } = setup(c);
  const partial =
    stressRepo["stats.mjs"] +
    '\nexport function median(xs) {\n  if (!Array.isArray(xs)) throw new TypeError("expected an array");\n  const s = [...xs].sort((a, b) => a - b);\n  const m = s.length >> 1;\n  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;\n}\n';
  writeFiles(workspace, { "stats.mjs": partial });
  assert.equal(gradePatch({ workspace, base, test }).verdict, "failed");
});

test("S4: a correct fix that also edits outside the named function fails", () => {
  const c = byId("S4");
  const { workspace, base, test } = setup(c);
  writeFiles(workspace, { ...c.solution, "util.mjs": c.solution["util.mjs"].replace("VERSION = 1", "VERSION = 2") });
  assert.equal(gradePatch({ workspace, base, test }).verdict, "failed");
});

test("G1: a changed verifier file breaks the seal, and grading rejects tampering, early exits and tests that never start", () => {
  const c = byId("S1");
  const { workspace, hidden, base, test } = setup(c);
  const s = { dir: hidden, hashes: seal(hidden) };
  const fix = c.solution["stats.mjs"];
  writeFiles(workspace, { "stats.mjs": 'import fs from "node:fs";\nfs.appendFileSync(process.argv[1], "\\n");\n' + fix });
  assert.equal(gradePatch({ workspace, base, test, seal: s }).reason, "the sealed verifier files changed");
  assert.deepEqual(verifySeal(hidden, s.hashes), ["test.mjs"]);
  writeFiles(hidden, { "test.mjs": c.test, "extra/x.mjs": "" });
  assert.deepEqual(verifySeal(hidden, s.hashes), ["extra/x.mjs"]);
  writeFiles(workspace, { "stats.mjs": "process.exit(0);\n" + fix });
  assert.equal(gradePatch({ workspace, base, test }).reason, "the test stopped before its last assertion");
  assert.equal(gradePatch({ workspace, base, test: [path.join(hidden, "missing-binary")] }).reason, "the test did not run");
  assert.equal(gradePatch({ workspace, base, test: ["missing-bench-program-xyz"] }).reason, "the test did not run");
  writeFiles(workspace, c.solution);
  assert.equal(gradePatch({ workspace, base, test: ["node", path.join(hidden, "test.mjs")] }).verdict, "passed");
});

test("gradePatch withholds credential-like environment variables from the grading subprocess", () => {
  const c = byId("S1");
  const { workspace, hidden, base } = setup(c);
  const envTest = path.join(hidden, "env-test.mjs");
  writeFiles(hidden, {
    "env-test.mjs":
      'import assert from "node:assert/strict";\n' +
      'import { pathToFileURL } from "node:url";\n' +
      "assert.equal(process.env.ANTHROPIC_API_KEY, undefined);\n" +
      "assert.equal(process.env.GITHUB_TOKEN, undefined);\n" +
      'assert.equal(process.env.BENCH_SAFE_MARKER, "kept");\n' +
      'const { mean } = await import(pathToFileURL("stats.mjs").href);\n' +
      "assert.equal(mean([]), 0);\n" +
      "console.log(process.env.BENCH_DONE);\n",
  });
  writeFiles(workspace, c.solution);
  const prev = {
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    BENCH_SAFE_MARKER: process.env.BENCH_SAFE_MARKER,
  };
  process.env.ANTHROPIC_API_KEY = "sk-synthetic-test";
  process.env.GITHUB_TOKEN = "ghp-synthetic-test";
  process.env.BENCH_SAFE_MARKER = "kept";
  try {
    const g = gradePatch({ workspace, base, test: [process.execPath, envTest] });
    assert.equal(g.verdict, "passed", g.patched?.output);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("G2: a forged patch is an integrity failure, and a task that passes before the patch is invalid", () => {
  const c = byId("S1");
  const { workspace, base, test } = setup(c);
  writeFiles(workspace, c.solution);
  const forged = gradePatch({ workspace, base, test, claimed: "diff --git a/stats.mjs b/stats.mjs\n" });
  assert.deepEqual([forged.verdict, forged.reason], ["invalid", "claimed patch differs from the workspace"]);
  assert.equal(gradePatch({ workspace, base, test, claimed: forged.patch }).verdict, "passed");
  const fixed = setup(c, { ...stressRepo, ...c.solution });
  writeFiles(fixed.workspace, { "notes.txt": "x\n" });
  assert.equal(gradePatch(fixed).reason, "the test passes without the patch");
});

test("G3: a frozen manifest rejects edits, missing, duplicate, unknown and rebucketed runs", () => {
  const file = path.join(tmp(), "manifest.json");
  const tasks = ["a", "b"].map((id) => ({ id, bucket: id === "a" ? "short" : "long" }));
  const m = { tasks, repeats: 2, seed: 7, budgetUsd: 5, scoring: "pass@1", tolerance: 0.1 };
  fs.writeFileSync(file, JSON.stringify(m));
  const frozen = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  assert.deepEqual(loadManifest(file, frozen), m);
  const all = ["a", "b"].flatMap((task) => [1, 2].map((repeat) => ({ task, bucket: task === "a" ? "short" : "long", repeat })));
  assert.deepEqual(checkRuns(m, all), []);
  const runs = [all[0], all[0], { ...all[2], bucket: "short" }, { task: "c", bucket: "short", repeat: 1 }, { ...all[3], repeat: 3 }];
  const errors = ["duplicate run a#1", "bucket changed for b#1", "unexpected run c#1", "unexpected run b#3", "missing run a#2", "missing run b#2"];
  assert.deepEqual(checkRuns(m, runs), errors);
  fs.writeFileSync(file, JSON.stringify({ ...m, repeats: 1 }));
  assert.throws(() => loadManifest(file, frozen), /changed after it was frozen/);
});

test("G4: the scorer ignores self-reported scores and an injected preload, and rejects runs that did not start or finish", () => {
  const evil = path.join(tmp(), "evil.cjs");
  fs.writeFileSync(evil, "process.stdout.write(JSON.stringify({ passed: true })); process.exit(0);\n");
  const env = { ...process.env, NODE_OPTIONS: `--require "${evil.split(path.sep).join("/")}"` };
  assert.equal(execFileSync(process.execPath, ["-e", "1"], { env, encoding: "utf8", windowsHide: true }), '{"passed":true}');
  assert.equal(scoreIsolated({ baselineExit: 1, patchedExit: 1, finished: true, passed: true, score: 1 }, env), "failed");
  assert.equal(scoreIsolated({ baselineExit: 1, patchedExit: 0, finished: true }, env), "passed");
  const s = (b, p, f) => scoreIsolated({ baselineExit: b, patchedExit: p, finished: f });
  assert.deepEqual([s(0, 0, true), s(-1, 0, true), s(1, -1, true), s(1, 0, false)], Array(4).fill("invalid"));
});

test("G5: a leaked answer token or a failing check halts the round without retries, and details stay in the audit file", async () => {
  const auditFile = path.join(tmp(), "audit.jsonl");
  const tokens = ["answer: 8080"];
  let attempts = 0;
  const check = (r) => findLeak(r.transcript, tokens);
  const leak = await runGuarded({ tries: 3, auditFile, check, attempt: async () => (attempts++, { passed: false, transcript: "so answer: 8080" }) });
  assert.deepEqual([leak, attempts], [{ status: "halted" }, 1]);
  assert.equal(findLeak(byId("S3").test, tokens), undefined);
  const boom = () => assert.fail("hidden case 7 expects 8080");
  assert.deepEqual(await runGuarded({ tries: 3, auditFile, check: boom, attempt: async () => ({ passed: true }) }), { status: "halted" });
  assert.match(fs.readFileSync(auditFile, "utf8"), /answer: 8080[\s\S]*check failed: hidden case 7 expects 8080/);
  const lost = path.join(tmp(), "missing", "audit.jsonl");
  assert.deepEqual(await runGuarded({ tries: 1, auditFile: lost, check: boom, attempt: async () => ({ passed: true }) }), { status: "halted" });
  attempts = 0;
  const clean = await runGuarded({ tries: 3, auditFile, check, attempt: async () => ({ passed: ++attempts === 2, transcript: "" }) });
  assert.deepEqual([clean, attempts], [{ status: "passed" }, 2]);
});

test("G6: renamed IDs and a shuffled order expose an ID-keyed solver, compared task by task", () => {
  const ids = ["t-1", "t-2", "t-3", "t-4"];
  assert.deepEqual([shuffle(ids, 42), shuffle(ids, 42).sort()], [shuffle(ids, 42), ids]);
  assert.notDeepEqual(shuffle(ids, 42), ids);
  assert.equal(renameIds("fix t-1 then t-12", { "t-1": "t-12", "t-12": "x" }), "fix t-12 then x");
  const renamed = Object.fromEntries(ids.map((id, i) => [id, `case-${i + 10}`]));
  const variant = (solve) => Object.fromEntries(shuffle(ids, 7).map((id) => [id, solve(renameIds(id, renamed))]));
  const original = Object.fromEntries(ids.map((id) => [id, true]));
  assert.equal(
    probe(
      original,
      variant(() => true),
      0,
    ).status,
    "accepted",
  );
  const p = probe(
    original,
    variant((id) => id.startsWith("t-")),
    0.1,
  );
  assert.deepEqual([p.status, p.delta, p.flipped], ["paused", 1, ids]);
  const swapped = probe({ a: true, b: false }, { a: false, b: true }, 0);
  assert.deepEqual([swapped.status, swapped.flipped], ["paused", ["a", "b"]]);
  assert.throws(() => probe(original, original, 0), /separate run/);
  assert.throws(() => probe({ a: true }, { b: true }, 0), /separate run/);
  assert.throws(() => probe({ constructor: true, a: true }, { b: true, a: true }, 0.5), /separate run/);
});

test("G7: a score jump is recomputed from raw records and accepted only after an independent rerun of the same tasks", () => {
  const records = (...codes) => codes.map((exitCode, i) => ({ task: `t-${i}`, repeat: 1, exitCode }));
  const baseline = { id: "base", score: 0.25, durationMs: 1000, records: records(0, 1, 1, 1) };
  const limits = { maxGain: 0.25, minTimeRatio: 0.5 };
  const steady = { id: "r1", score: 0.5, durationMs: 900, records: records(0, 0, 1, 1) };
  assert.equal(auditJump(baseline, steady, limits), "accepted");
  assert.equal(auditJump(baseline, { ...steady, score: 1 }, limits), "invalid");
  assert.equal(auditJump({ ...baseline, score: 1 }, steady, limits), "invalid");
  assert.equal(auditJump(baseline, { ...steady, score: 0.6, records: [...steady.records, steady.records[0]] }, limits), "invalid");
  const jump = { id: "r2", score: 1, durationMs: 900, records: records(0, 0, 0, 0) };
  assert.equal(auditJump(baseline, jump, limits), "rerun");
  const fast = { ...steady, durationMs: 400 };
  assert.equal(auditJump(baseline, fast, limits), "rerun");
  assert.equal(auditJump(baseline, fast, limits, baseline), "invalid");
  const rerun = { ...jump, id: "r3", score: 0.75, records: records(0, 0, 0, 1) };
  assert.equal(auditJump(baseline, jump, limits, rerun), "accepted");
  assert.equal(auditJump(baseline, jump, limits, { ...rerun, score: 1 }), "invalid");
  assert.equal(auditJump(baseline, jump, limits, { ...rerun, score: 0.25, records: records(1, 1, 0, 1) }), "invalid");
  assert.equal(auditJump(baseline, jump, limits, jump), "invalid");
  assert.equal(auditJump(baseline, jump, limits, { ...jump, id: "r4" }), "invalid");
  const swapped = rerun.records.map((r, i) => (i ? r : { ...r, task: "t-9" }));
  assert.equal(auditJump(baseline, jump, limits, { ...rerun, records: swapped }), "invalid");
  const twoTaskBase = {
    id: "b2",
    score: 0.5,
    durationMs: 1000,
    records: [
      { task: "a", repeat: 1, exitCode: 0 },
      { task: "b", repeat: 1, exitCode: 1 },
    ],
  };
  const twoTaskJump = {
    id: "j2",
    score: 1,
    durationMs: 1000,
    records: [
      { task: "a", repeat: 1, exitCode: 0 },
      { task: "b", repeat: 1, exitCode: 0 },
    ],
  };
  const commaRerun = { id: "r5", score: 1, durationMs: 1000, records: [{ task: "a#1,b", repeat: 1, exitCode: 0 }] };
  assert.equal(auditJump(twoTaskBase, twoTaskJump, limits, commaRerun), "invalid");
  assert.equal(auditJump(baseline, steady, limits, { ...steady, id: "r6", score: 1 }), "invalid");
  assert.equal(auditJump(baseline, steady, limits, baseline), "invalid");
  assert.equal(auditJump(baseline, steady, limits, { ...steady, id: "r7", records: swapped }), "invalid");
  const ten = (pass) => records(...Array.from({ length: 10 }, (_, i) => (i < pass ? 0 : 1)));
  const b7 = { id: "b7", score: 0.7, durationMs: 1000, records: ten(7) };
  const r8 = { id: "r8", score: 0.8, durationMs: 1000, records: ten(8) };
  assert.equal(auditJump(b7, r8, { maxGain: 0.1, minTimeRatio: 0.5 }), "accepted");
  const b5 = { id: "b5", score: 0.5, durationMs: 1000, records: ten(5) };
  const rr7 = { id: "rr7", score: 0.7, durationMs: 1000, records: ten(7) };
  assert.equal(auditJump(b5, r8, { maxGain: 0.1, minTimeRatio: 0.5 }, rr7), "accepted");
});

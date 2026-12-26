// SWE-bench, Harbor and image cases, run against a fake sandbox: no Docker, no network, no model.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import {
  artifactHostPaths,
  checkImageRef,
  docker,
  LABEL,
  removeRunContainers,
  RUN_LABEL,
  loadCase,
  loadHarborTask,
  parseReward,
  loadHarborTasks,
  readPredictions,
  runCases,
  runHarbor,
  runSwebench,
  scoringHint,
  shq,
  swebenchImage,
  swebenchTask,
} from "@pure-agent/bench";
import { fakeClient, text } from "../../../test/helpers.mjs";

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pure-test-")));
const model = { model: "claude-opus-5-5", effort: "high" };
const client = () => fakeClient(() => ({ content: [text("done")] }));

/** Containers that answer exec() from `reply(command, image)` and record what was done to them. */
function fakeSandbox(reply = () => ({}), exists = () => false, overrides = {}) {
  const log = { built: [], started: [], commands: [], copiedIn: [], copiedOut: [], disposed: 0 };
  const sandbox = {
    async build(_dir, tag) {
      log.built.push(tag);
    },
    async start(image, opts) {
      log.started.push({ image, ...opts });
      return {
        cwd: opts.workdir,
        platform: "posix",
        shell: "bash",
        async exec(command) {
          log.commands.push(command);
          return { stdout: "", stderr: "", exitCode: 0, ...reply(command, image) };
        },
        resolve: async (p) => path.posix.resolve(opts.workdir, p),
        readFile: async (p) => `contents of ${p}`,
        writeFile: async () => {},
        list: async () => [],
        exists: async (p) => exists(p),
        async copyIn(host, container) {
          log.copiedIn.push([path.basename(host), container]);
        },
        async copyOut(container, host) {
          fs.writeFileSync(host, `copied from ${container}`);
          log.copiedOut.push(container);
        },
        async dispose() {
          log.disposed++;
        },
        ...overrides,
      };
    },
  };
  return { sandbox, log };
}

function harborTask(toml) {
  const dir = path.join(tmp(), "task-1");
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
  fs.writeFileSync(path.join(dir, "instruction.md"), "Do the thing.");
  fs.writeFileSync(path.join(dir, "task.toml"), toml);
  return dir;
}

describe("bench adapters", () => {
  function accounting(outDir) {
    const pricingFile = path.join(outDir, "pricing.json");
    const rates = { uncached_input: 2, cache_read: 1, cache_write: 3, output: 10 };
    fs.writeFileSync(pricingFile, JSON.stringify({ version: "v1", date: "2026-12-01", unit: "USD/MTok", models: { "m-1": rates } }));
    const usage = { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 50, cache_creation_input_tokens: 0 };
    const provider = {
      name: "fake",
      async sample() {
        return { model: "m-1", usage, content: [text("answer")], stop_reason: "end_turn", role: "assistant", type: "message", id: "msg" };
      },
    };
    return { provider, pricingFile };
  }

  test("Harbor accounts through verification and keeps the agent transcript separate", async (t) => {
    const outDir = tmp();
    let now = 100;
    t.mock.method(Date, "now", () => now);
    const { sandbox } = fakeSandbox((cmd) => {
      if (cmd.startsWith("cd /logs/verifier")) {
        now = 350;
        return { stdout: "reward.txt\n1" };
      }
      return {};
    });
    const tasks = [loadHarborTask(harborTask(""))];
    const options = { models: [model], outDir, sandbox, accounting: accounting(outDir) };
    const [trial] = await runHarbor(tasks, options);
    const dir = path.join(outDir, "accounting");
    const results = JSON.parse(fs.readFileSync(path.join(dir, "results.json"), "utf8"));
    assert.equal(results.passed, 1);
    assert.equal(results.totalUsd, 0.00035);
    assert.equal(results.endToEndMs.p50, 250);
    assert.match(fs.readFileSync(path.join(trial.dir, "log.jsonl"), "utf8"), /answer/);
    assert.doesNotMatch(fs.readFileSync(path.join(dir, "log.jsonl"), "utf8"), /answer/);
    await assert.rejects(runHarbor(tasks, options), { code: "EEXIST" });
  });

  test("Harbor excludes shared image builds from both concurrent trials (#223)", async (t) => {
    const outDir = tmp();
    let now = 100;
    t.mock.method(Date, "now", () => now);
    const { sandbox } = fakeSandbox((cmd) => (cmd.startsWith("cd /logs/verifier") ? { stdout: "reward.txt\n1" } : {}));
    sandbox.build = async () => {
      await Promise.resolve();
      now += 500;
    };
    const task = loadHarborTask(harborTask('[verifier]\nenvironment_mode = "separate"'));
    await runHarbor([task], { models: [model], trials: 2, concurrency: 2, outDir, sandbox, accounting: accounting(outDir) });
    const results = JSON.parse(fs.readFileSync(path.join(outDir, "accounting", "results.json"), "utf8"));
    assert.equal(results.passed, 2);
    assert.equal(now, 1100);
    assert.deepEqual(results.endToEndMs, { p50: 0, p90: 0 });
  });

  test("a Harbor task folder loads, alone or from tasks/", () => {
    const dir = harborTask(
      `[agent]\nnetwork_mode = "no-network"\ntimeout_sec = 60.0\n[verifier]\nenvironment_mode = "separate"\n[environment]\ndocker_image = "img"\n`,
    );
    const t = loadHarborTask(dir);
    assert.equal(t.image, "img");
    assert.equal(t.agentNetwork, "none");
    assert.equal(t.agentTimeoutSec, 60);
    assert.equal(t.verifierNetwork, "bridge");
    assert.equal(t.verifierSeparate, true);
    assert.equal(t.workdir, "/app");
    const root = tmp();
    fs.cpSync(dir, path.join(root, "tasks", "task-1"), { recursive: true });
    assert.deepEqual(
      loadHarborTasks(root).map((x) => x.name),
      ["task-1"],
    );
    assert.deepEqual(loadHarborTasks(root, /nope/), []);
  });

  test("swebench image naming matches the published images", () => {
    assert.equal(swebenchImage({ instance_id: "django__django-11099" }), "docker.io/swebench/sweb.eval.x86_64.django_1776_django-11099:latest");
    assert.equal(swebenchImage({ instance_id: "x__y-1", image_name: "Mine:1" }), "Mine:1");
    assert.match(
      swebenchTask({ repo: "a/b", problem_statement: "  It breaks. \n" }),
      /<issue>\nIt breaks.\n<\/issue>[\s\S]*a\/b is checked out at \/testbed/,
    );
    assert.match(
      scoringHint("verified", "out/preds.jsonl", "r1"),
      /sb-cli submit swe-bench_verified test --predictions_path out\/preds.jsonl --run_id r1/,
    );
    assert.doesNotMatch(scoringHint("me/custom", "p", "r"), /sb-cli/);
    assert.doesNotMatch(scoringHint("full", "p", "r"), /sb-cli/); // sb-cli has no Full subset
    assert.match(scoringHint("full", "p", "r"), /--dataset_name princeton-nlp\/SWE-bench /);
    assert.equal(shq("it's"), `'it'\\''s'`);
  });

  test("swebench: one prediction per instance in preds.jsonl, and a rerun skips them", async () => {
    const patch = "diff --git a/f.py b/f.py\n+fixed\n";
    const { sandbox, log } = fakeSandbox((cmd) => (cmd.includes("git diff --cached") || cmd.includes("diff --cached") ? { stdout: patch } : {}));
    const out = tmp();
    const instances = [
      { instance_id: "a__b-1", repo: "a/b", base_commit: "c", problem_statement: "one" },
      { instance_id: "a__b-2", repo: "a/b", base_commit: "c", problem_statement: "two" },
    ];
    const rs = await runSwebench(instances, { models: [model], outDir: out, client: client(), sandbox });
    assert.deepEqual(
      rs.map((r) => r.error),
      [undefined, undefined],
    );
    assert.deepEqual(
      log.started.map((s) => [s.image, s.workdir]),
      [
        ["docker.io/swebench/sweb.eval.x86_64.a_1776_b-1:latest", "/testbed"],
        ["docker.io/swebench/sweb.eval.x86_64.a_1776_b-2:latest", "/testbed"],
      ],
    );
    assert.equal(log.disposed, 2);
    const preds = readPredictions(path.join(out, "preds.jsonl"));
    assert.deepEqual(preds.get("a__b-1"), { instance_id: "a__b-1", model_name_or_path: "pure-agent/claude-opus-5-5", model_patch: patch });
    assert.equal(fs.readFileSync(path.join(rs[0].dir, "model.patch"), "utf8"), patch);
    assert.ok(fs.existsSync(path.join(rs[0].dir, "log.jsonl")));

    const again = await runSwebench([...instances, { ...instances[0], instance_id: "a__b-3" }], {
      models: [model],
      outDir: out,
      client: client(),
      sandbox,
    });
    assert.deepEqual(
      again.map((r) => r.task),
      ["a__b-3"],
    );
    assert.equal(readPredictions(path.join(out, "preds.jsonl")).size, 3);
    await assert.rejects(runSwebench(instances, { models: [model, model], outDir: out, sandbox }), /one model at a time/);
  });

  test("swebench: a resumed run keeps the earlier results.json rows, one per instance", async () => {
    const { sandbox, log } = fakeSandbox();
    const out = tmp();
    const inst = (id) => ({ instance_id: id, repo: "a/b", base_commit: "c", problem_statement: id });
    const opts = { models: [{ model: "fixture", effort: "low" }], maxTurns: 0, client: {}, outDir: out, sandbox };
    const resultsFile = path.join(out, "results.json");
    const rows = () => JSON.parse(fs.readFileSync(resultsFile, "utf8"));

    await runSwebench([inst("a__b-1")], opts);
    const first = fs.readFileSync(resultsFile, "utf8");
    assert.deepEqual(
      rows().map((r) => r.task),
      ["a__b-1"],
    );
    // A resume with nothing left to run leaves results.json exactly as it was.
    assert.deepEqual(await runSwebench([inst("a__b-1")], opts), []);
    assert.equal(fs.readFileSync(resultsFile, "utf8"), first);
    // A partial resume adds the new rows after the earlier ones.
    await runSwebench([inst("a__b-1"), inst("a__b-2")], opts);
    assert.deepEqual(
      rows().map((r) => r.task),
      ["a__b-1", "a__b-2"],
    );
    assert.deepEqual(rows()[0], JSON.parse(first)[0]);
    // An instance retried (its preds.jsonl line deleted) replaces its old row instead of adding a second.
    const predsFile = path.join(out, "preds.jsonl");
    fs.writeFileSync(predsFile, fs.readFileSync(predsFile, "utf8").split("\n").slice(1).join("\n"));
    await runSwebench([inst("a__b-1"), inst("a__b-2")], opts);
    assert.deepEqual(
      rows().map((r) => r.task),
      ["a__b-1", "a__b-2"],
    );
    assert.equal(readPredictions(predsFile).size, 2);
    assert.equal(log.started.length, 3);
    // A results.json that can't be merged into stops the run before anything runs or is overwritten.
    fs.writeFileSync(resultsFile, "{oops");
    await assert.rejects(runSwebench([inst("a__b-3")], opts), /results.json is not a list of results/);
    assert.equal(fs.readFileSync(resultsFile, "utf8"), "{oops");
    assert.equal(log.started.length, 3);
  });

  test("harbor: build once, collect, verify in a separate container, read the reward", async () => {
    const dir = harborTask(
      `artifacts = ["/logs/artifacts/model.patch"]\n[verifier]\nenvironment_mode = "separate"\n[[verifier.collect]]\ncommand = "collect-it"\n`,
    );
    const { sandbox, log } = fakeSandbox(
      (cmd) =>
        cmd.startsWith("cd /logs/verifier") ? { stdout: 'reward.json\n{"reward": 1.0}\n' } : cmd.includes("test.sh") ? { stdout: "1 passed" } : {},
      (p) => p === "/logs/artifacts/model.patch",
    );
    const out = tmp();
    const rs = await runHarbor([loadHarborTask(dir)], { models: [model], trials: 2, outDir: out, client: client(), sandbox });
    assert.deepEqual(
      rs.map((r) => [r.error, r.score, r.passed]),
      [
        [undefined, 1, true],
        [undefined, 1, true],
      ],
    );
    // the environment and verifier images are each built once for both trials
    assert.deepEqual(log.built, ["pure-bench-env-task-1", "pure-bench-verifier-task-1"]);
    assert.deepEqual(
      log.started.map((s) => [s.image, s.network]),
      [
        ["pure-bench-env-task-1", "bridge"],
        ["pure-bench-verifier-task-1", "bridge"],
        ["pure-bench-env-task-1", "bridge"],
        ["pure-bench-verifier-task-1", "bridge"],
      ],
    );
    assert.equal(log.disposed, 4);
    assert.ok(log.commands.includes("collect-it"));
    assert.ok(log.commands.some((c) => c.startsWith("git config --global --add safe.directory '/app';")));
    assert.deepEqual(log.copiedIn[0], ["model.patch", "/logs/artifacts/model.patch"]);
    assert.equal(rs[0].artifacts[0].content, "copied from /logs/artifacts/model.patch");
    assert.equal(fs.readFileSync(path.join(rs[0].dir, "verifier.log"), "utf8"), "1 passed");
    assert.match(fs.readFileSync(path.join(out, "report.html"), "utf8"), /100%/);
  });

  test("harbor: a missing reward is an error, not a score of 0", async () => {
    const dir = harborTask(`[environment]\ndocker_image = "img"\n`);
    const { sandbox, log } = fakeSandbox((cmd) => (cmd.startsWith("cd /logs/verifier") ? { exitCode: 3 } : {}));
    const [r] = await runHarbor([loadHarborTask(dir)], { models: [model], outDir: tmp(), client: client(), sandbox });
    assert.match(r.error, /verifier: no reward.json or reward.txt/);
    assert.equal(r.score, null);
    assert.deepEqual(log.built, []);
    assert.deepEqual(log.copiedIn, [[".", "/tests"]]);
  });

  test("a case with an image runs in the sandbox: workspace copied in, graders run there", async () => {
    const dir = path.join(tmp(), "boxed");
    fs.mkdirSync(path.join(dir, "workspace"), { recursive: true });
    fs.writeFileSync(path.join(dir, "instruction.md"), "Draw.");
    fs.writeFileSync(
      path.join(dir, "case.toml"),
      `artifacts = ["out.png"]\n[environment]\nimage = "node:22"\nworkdir = "/w"\n[[grade]]\nrun = "check"\n`,
    );
    const { sandbox, log } = fakeSandbox(
      (cmd) => (cmd === "check" ? { exitCode: 0 } : {}),
      (p) => p === "/w/out.png",
    );
    const [r] = await runCases([loadCase(dir)], { models: [model], outDir: tmp(), client: client(), sandbox });
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.score, 1);
    assert.deepEqual(
      log.started.map((s) => [s.image, s.workdir]),
      [["node:22", "/w"]],
    );
    assert.deepEqual(log.copiedIn, [[".", "/w"]]);
    assert.deepEqual(log.copiedOut, ["/w/out.png"]);
    assert.ok(log.commands.includes("mkdir -p '/w'") && log.commands.includes("check"));
    assert.equal(log.disposed, 1);
  });
  test("swebench: the patch is taken against base_commit, so committed work is kept", async () => {
    const { sandbox, log } = fakeSandbox();
    await runSwebench([{ instance_id: "a__b-9", repo: "a/b", base_commit: "abc123", problem_statement: "x" }], {
      models: [model],
      outDir: tmp(),
      client: client(),
      sandbox,
    });
    const diff = log.commands.find((c) => c.includes("diff --cached"));
    assert.match(diff, /diff --cached --no-color 'abc123'$/);
  });

  test("an image case whose setup fails after start still removes its container", async () => {
    const dir = path.join(tmp(), "boxed");
    fs.mkdirSync(path.join(dir, "workspace"), { recursive: true });
    fs.writeFileSync(path.join(dir, "instruction.md"), "x");
    fs.writeFileSync(path.join(dir, "case.toml"), `[environment]\nimage = "node:22"\n`);
    const copyFails = fakeSandbox(
      () => ({}),
      () => false,
      { copyIn: async () => Promise.reject(new Error("docker cp failed")) },
    );
    const [a] = await runCases([loadCase(dir)], { models: [model], outDir: tmp(), client: client(), sandbox: copyFails.sandbox });
    assert.match(a.error, /docker cp failed/);
    assert.equal(copyFails.log.disposed, 1);
    const mkdirFails = fakeSandbox((cmd) => (cmd.startsWith("mkdir") ? { exitCode: 1, stderr: "read-only" } : {}));
    const [b] = await runCases([loadCase(dir)], { models: [model], outDir: tmp(), client: client(), sandbox: mkdirFails.sandbox });
    assert.match(b.error, /mkdir \/work failed: read-only/);
    assert.equal(mkdirFails.log.disposed, 1);
  });

  test("harbor: a reward.json the agent planted in a shared environment doesn't count", async () => {
    const dir = harborTask(`[environment]\ndocker_image = "img"\n`);
    // A tiny container filesystem: the agent leaves a passing reward; test.sh writes none.
    let planted = true;
    const { sandbox, log } = fakeSandbox((cmd) => {
      if (cmd.startsWith("rm -rf /logs/verifier")) planted = false;
      if (cmd.startsWith("cd /logs/verifier")) return planted ? { stdout: 'reward.json\n{"reward": 1}' } : { exitCode: 3 };
      return {};
    });
    const [r] = await runHarbor([loadHarborTask(dir)], { models: [model], outDir: tmp(), client: client(), sandbox });
    assert.equal(r.score, null);
    assert.match(r.error, /verifier: no reward.json or reward.txt/);
    assert.ok(log.commands.includes("rm -rf /tests"));
  });

  test("harbor rewards follow Harbor: json wins, finite numbers only, and pure-bench scores 0..1", () => {
    assert.equal(parseReward("reward.txt", "0.5\n"), 0.5);
    assert.equal(parseReward("reward.json", "1"), 1);
    assert.equal(parseReward("reward.json", '{"reward": 0.25, "speed": 9}'), 0.25);
    assert.equal(parseReward("reward.json", '{"accuracy": 1}'), 1);
    assert.throws(() => parseReward("reward.txt", "2"), /reward 2 is outside 0..1/);
    assert.throws(() => parseReward("reward.json", '{"reward": -0.1}'), /outside 0..1/);
    assert.throws(() => parseReward("reward.txt", ""), /reward.txt is empty/);
    assert.throws(() => parseReward("reward.txt", "nan"), /not a finite number/);
    assert.throws(() => parseReward("reward.json", '{"reward": "1"}'), /reward "1" is not a finite number/);
    assert.throws(() => parseReward("reward.json", "true"), /not a finite number/);
    assert.throws(() => parseReward("reward.json", '{"a": 1, "b": 0}'), /2 rewards and none named "reward"/);
    assert.throws(() => parseReward("reward.json", "{oops"), /reward.json is not JSON: \{oops/);
  });

  test("harbor: a bad reward is an error that keeps the agent's own error, and never a score", async () => {
    const dir = harborTask(`[environment]\ndocker_image = "img"\n`);
    for (const [reward, why] of [
      ["reward.txt\n2", /reward 2 is outside 0..1/],
      ["reward.json\nnot json", /reward.json is not JSON/],
      ["reward.txt\nhigh", /not a finite number/],
    ]) {
      const { sandbox } = fakeSandbox((cmd) => (cmd.startsWith("cd /logs/verifier") ? { stdout: reward } : {}));
      const failing = fakeClient(() => {
        throw Object.assign(new Error("overloaded"), { status: 529 });
      });
      const [r] = await runHarbor([loadHarborTask(dir)], { models: [model], outDir: tmp(), client: failing, sandbox });
      assert.equal(r.score, null);
      assert.equal(r.passed, null);
      assert.match(r.error, /^API error 529: overloaded; verifier: /);
      assert.match(r.error, why);
    }
  });

  test("harbor: an artifact that comes out as a symlink is refused, never read on the host", async () => {
    const secret = path.join(tmp(), "secret.txt");
    fs.writeFileSync(secret, "host secret");
    const dir = harborTask(`artifacts = ["/logs/artifacts/model.patch"]\n[environment]\ndocker_image = "img"\n`);
    const copyOut = async (_container, host) => {
      // docker cp copies a link as a link; on Windows a junction stands in for it (no privilege needed).
      if (process.platform === "win32") fs.symlinkSync(path.dirname(secret), host, "junction");
      else fs.symlinkSync(secret, host);
    };
    const { sandbox } = fakeSandbox(
      (cmd) => (cmd.startsWith("cd /logs/verifier") ? { stdout: "reward.txt\n1" } : {}),
      (p) => p === "/logs/artifacts/model.patch",
      { copyOut },
    );
    const [r] = await runHarbor([loadHarborTask(dir)], { models: [model], outDir: tmp(), client: client(), sandbox });
    assert.equal(r.error, undefined, r.error);
    assert.deepEqual(r.artifacts, []);
    assert.match(r.note, /artifact \/logs\/artifacts\/model.patch is a symlink; not copied/);
    assert.ok(!fs.existsSync(path.join(r.dir, "artifacts", "logs", "artifacts", "model.patch")));
    assert.equal(r.score, 1);
  });

  test("harbor: artifacts that share a file name each reach the separate verifier with their own contents", async () => {
    const dir = harborTask(`artifacts = ["/left/data.txt", "/right/data.txt"]\n[verifier]\nenvironment_mode = "separate"\n`);
    const files = { "/left/data.txt": "left side", "/right/data.txt": "right side" };
    const copiedIn = [];
    const { sandbox } = fakeSandbox(
      (cmd) => (cmd.startsWith("cd /logs/verifier") ? { stdout: "reward.txt\n1" } : {}),
      (p) => p in files,
      {
        copyOut: async (container, host) => fs.writeFileSync(host, files[container]),
        copyIn: async (host, container) => copiedIn.push([container, fs.readFileSync(host, "utf8")]),
      },
    );
    const [r] = await runHarbor([loadHarborTask(dir)], { models: [model], outDir: tmp(), client: client(), sandbox });
    assert.equal(r.error, undefined, r.error);
    assert.deepEqual(copiedIn, [
      ["/left/data.txt", "left side"],
      ["/right/data.txt", "right side"],
    ]);
    assert.deepEqual(
      r.artifacts.map((a) => [a.path, a.content]),
      [
        ["left/data.txt", "left side"],
        ["right/data.txt", "right side"],
      ],
    );
    assert.equal(fs.readFileSync(path.join(r.dir, "artifacts", "left", "data.txt"), "utf8"), "left side");
    assert.equal(fs.readFileSync(path.join(r.dir, "artifacts", "right", "data.txt"), "utf8"), "right side");
  });

  test("harbor artifact host paths stay inside artifacts/, safe on any host, and distinct", () => {
    const paths = ["/logs/artifacts/model.patch", "out/../../../../etc/passwd", "C:/win/a.txt", "/x/a:b", "/x/a_b", "/x/A_B", "/d/CON.txt"];
    const hostPaths = artifactHostPaths([...paths, "/d/end.", "/app/rel"], "/app");
    assert.deepEqual(Object.fromEntries(hostPaths), {
      "/logs/artifacts/model.patch": "logs/artifacts/model.patch",
      "/etc/passwd": "etc/passwd",
      "/app/C:/win/a.txt": "app/C_/win/a.txt",
      "/x/a:b": "x/a_b",
      "/x/a_b": "x/2-a_b",
      "/x/A_B": "x/3-A_B",
      "/d/CON.txt": "d/_CON.txt",
      "/d/end.": "d/end_",
      "/app/rel": "app/rel",
    });
    // The same container path, however it is written, is staged once.
    assert.deepEqual([...artifactHostPaths(["rel", "/app/rel", "./rel"], "/app").values()], ["app/rel"]);
    for (const rel of hostPaths.values()) assert.ok(!rel.split("/").some((s) => s === ".." || s === "." || s.includes(":")), rel);
  });

  test("image references from task data are checked before docker sees them", async () => {
    assert.equal(checkImageRef("public.ecr.aws/x/y:z-v1.1@sha256:" + "a".repeat(64)), "public.ecr.aws/x/y:z-v1.1@sha256:" + "a".repeat(64));
    for (const bad of ["--privileged", "-v", "img name", "", "a;b"]) assert.throws(() => checkImageRef(bad), /invalid image reference/);
    assert.throws(() => loadHarborTask(harborTask(`[environment]\ndocker_image = "--privileged"\n`)), /invalid image reference "--privileged"/);
    const dir = path.join(tmp(), "c");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "instruction.md"), "x");
    fs.writeFileSync(path.join(dir, "case.toml"), `[environment]\nimage = "-v"\n`);
    assert.throws(() => loadCase(dir), /case.toml: \[environment\] invalid image reference "-v"/);
    const { sandbox, log } = fakeSandbox();
    const [r] = await runSwebench([{ instance_id: "x__y-1", repo: "x/y", base_commit: "c", problem_statement: "p", image_name: "-it" }], {
      models: [model],
      outDir: tmp(),
      client: client(),
      sandbox,
    });
    assert.match(r.error, /invalid image reference "-it"/);
    assert.equal(log.started.length, 0);
    assert.equal(LABEL, "pure-bench=1");
  });

  test("harbor: in a shared environment, processes the agent left running are stopped before verifying", async () => {
    const dir = harborTask(`[environment]\ndocker_image = "img"\n`);
    // A background writer the agent started keeps (re)writing a passing reward until it is killed.
    let writer = true;
    let reward = false;
    const { sandbox, log } = fakeSandbox((cmd) => {
      if (cmd.startsWith("kill -KILL -1")) writer = false;
      if (cmd.startsWith("rm -rf /logs/verifier")) reward = writer;
      if (cmd.startsWith("cd /logs/verifier")) return reward ? { stdout: "reward.txt\n1" } : { exitCode: 3 };
      return {};
    });
    const [r] = await runHarbor([loadHarborTask(dir)], { models: [model], outDir: tmp(), client: client(), sandbox });
    assert.equal(r.score, null);
    assert.match(r.error, /no reward.json or reward.txt/);
    const kill = log.commands.findIndex((c) => c.startsWith("kill -KILL -1"));
    assert.ok(kill >= 0 && kill < log.commands.findIndex((c) => c.startsWith("rm -rf /logs/verifier")));
  });

  test("an interrupt removes exactly this run's containers, found by their run label", () => {
    const calls = [];
    const run = (cmd, args) => (calls.push([cmd, ...args]), { stdout: args[0] === "ps" ? "abc\ndef\n" : "" });
    removeRunContainers(run);
    assert.match(RUN_LABEL, /^pure-bench\.run=[0-9a-f-]{36}$/);
    assert.deepEqual(calls, [
      ["docker", "ps", "-aq", "--filter", `label=${RUN_LABEL}`],
      ["docker", "rm", "-f", "abc", "def"],
    ]);
    calls.length = 0;
    removeRunContainers(() => (calls.push("ps"), { stdout: "" }));
    assert.deepEqual(calls, ["ps"]);
  });

  test("docker is the one on PATH, and a result with its error when there is none", async () => {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-docker-")));
    const windows = process.platform === "win32";
    const { PATH, NoDefaultCurrentDirectoryInExePath: only } = process.env;
    const before = process.cwd();
    try {
      if (windows) fs.copyFileSync(path.join(process.env.SystemRoot, "System32", "whoami.exe"), path.join(dir, "docker.exe"));
      else fs.writeFileSync(path.join(dir, "docker"), "#!/bin/sh\necho other\n", { mode: 0o755 });
      delete process.env.NoDefaultCurrentDirectoryInExePath; // a shell that sets it would hide the difference
      process.chdir(dir);
      process.env.PATH = windows ? "." : ":.";
      const none = await docker([]);
      assert.deepEqual([none.stdout, none.exitCode], ["", null]);
      assert.match(none.stderr, /docker.* on PATH/);
      process.env.PATH = dir;
      assert.equal((await docker([])).exitCode, 0);
    } finally {
      process.chdir(before);
      process.env.PATH = PATH;
      if (only !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = only;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20 }); // Windows holds a program for a moment after it ends
    }
  });
});

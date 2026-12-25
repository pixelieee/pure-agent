// `npm run test:live`: pure on a real model, for what a scripted model can't show: whether a model understands the
// tools, splits work and finishes. It uses the provider and key pure is set up with; arguments go to every run:
//   npm run test:live                      all scenarios, side by side
//   npm run test:live -- swarm -m p/model  the scenarios whose name has "swarm", on another model
// Each scenario works in a temporary folder and is judged by what is there afterwards, not by the model's words.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../packages/code/dist/main.js");
/** Each `pure` run: turns and time. The whole suite takes about 20,000 new input tokens. */
const LIMITS = ["--max-turns=30", "--timeout=4m", "--no-hooks", "--no-mcp", "--effort=low"];

const MODULES = {
  duration: {
    src: `// "1h30m" -> 5400 (seconds). Units: d, h, m, s. Throws on anything else.
export function parseDuration(s) {
  const m = /(\\d+)([hms])/.exec(s);
  return Number(m[1]) * { h: 3600, m: 60, s: 1 }[m[2]];
}
`,
    test: `import { parseDuration as p } from "../src/duration.js";
test("duration", () => { assert.equal(p("1h30m"), 5400); assert.equal(p("2d"), 172800); assert.throws(() => p("1h junk")); });
`,
  },
  csv: {
    src: `// One CSV line -> fields. Quoted fields may hold commas and doubled quotes.
export function parseLine(line) {
  return line.split(",");
}
`,
    test: `import { parseLine as p } from "../src/csv.js";
test("csv", () => { assert.deepEqual(p('"a,b",c'), ["a,b", "c"]); assert.deepEqual(p('"say ""hi""",'), ['say "hi"', ""]); });
`,
  },
  lru: {
    src: `// A cache that keeps the \`max\` most recently used entries.
export class LRU {
  constructor(max) { this.max = max; this.map = new Map(); }
  get(k) { return this.map.get(k); }
  set(k, v) { this.map.set(k, v); if (this.map.size > this.max) this.map.clear(); }
}
`,
    test: `import { LRU } from "../src/lru.js";
test("lru", () => {
  const c = new LRU(2);
  c.set("a", 1); c.set("b", 2); c.get("a"); c.set("c", 3);
  assert.deepEqual([c.get("a"), c.get("b"), c.get("c")], [1, undefined, 3]);
});
`,
  },
};

/** A project whose tests fail, one bug per module. Removed after the scenario, with its logs, unless it failed. */
function project(names, dirs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pure-live-"));
  dirs.push(dir);
  for (const d of ["src", "test"]) fs.mkdirSync(path.join(dir, d));
  fs.writeFileSync(path.join(dir, "package.json"), '{ "type": "module", "scripts": { "test": "node --test" } }\n');
  for (const n of names) {
    fs.writeFileSync(path.join(dir, "src", `${n}.js`), MODULES[n].src);
    fs.writeFileSync(path.join(dir, "test", `${n}.test.js`), testFile(n));
  }
  return dir;
}
const testFile = (n) => `import test from "node:test";\nimport assert from "node:assert/strict";\n${MODULES[n].test}`;

/** What code the model wrote gets of the environment: no keys. */
const KEPT = ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "TMPDIR"];
const PLAIN_ENV = Object.fromEntries(KEPT.flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])));

/** Whether the project's tests pass now, as they were written. */
function fixed(dir, names) {
  fs.rmSync(path.join(dir, "test"), { recursive: true, force: true, maxRetries: 3 });
  fs.mkdirSync(path.join(dir, "test"));
  for (const n of names) fs.writeFileSync(path.join(dir, "test", `${n}.test.js`), testFile(n));
  return spawnSync(process.execPath, ["--test"], { cwd: dir, env: PLAIN_ENV, timeout: 20_000, killSignal: "SIGKILL" }).status === 0;
}

/** Remove what a scenario left; a program that still has it open is no failure of the scenario. */
function remove(file) {
  try {
    fs.rmSync(file, { recursive: true, force: true, maxRetries: 3 });
  } catch (err) {
    console.log(`       left behind: ${file} (${err.code})`);
  }
}

/** A line of --json; one that is not JSON becomes the run's error. */
function parse(line) {
  try {
    return JSON.parse(line);
  } catch {
    return { type: "error", message: `not JSON: ${line.slice(0, 200)}` };
  }
}

/** One `pure --json` task: its events, by agent, and how it ended. */
function pure(dir, args, task) {
  return new Promise((resolve) => {
    const own = ["--json", "-y", `--cwd=${dir}`, `--session=${dir}.jsonl`];
    const child = spawn(process.execPath, [CLI, ...own, ...LIMITS, ...extra, ...args, task], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (err += d));
    child.on("close", (code) => {
      const lines = out.split("\n").filter(Boolean).map(parse);
      const done = lines.find((l) => l.event?.type === "done" && l.agent === "agent")?.event;
      const failed = lines.find((l) => l.type === "error")?.message ?? (done ? undefined : err.trim() || `exit ${code}`);
      const error = failed ?? (done.stopReason === "end_turn" ? undefined : `stopped before it finished: ${done.stopReason}`);
      const calls = lines.filter((l) => l.event?.type === "tool_call").map((l) => ({ agent: l.agent, name: l.event.name, input: l.event.input }));
      resolve({ done, error, calls, workers: [...new Set(done?.children?.map((c) => c.path) ?? [])] });
    });
  });
}

const SCENARIOS = {
  async "solo: fix a bug"(check, dirs) {
    const dir = project(["duration"], dirs);
    const r = await pure(dir, [], "The test in test/ fails because of a bug in src/. Fix the source, not the test, and run the tests.");
    check(!r.error, r.error);
    check(fixed(dir, ["duration"]), "the tests still fail");
    return [r];
  },
  async "swarm: fix three modules, then a follow-up in a later session"(check, dirs) {
    const names = Object.keys(MODULES);
    const dir = project(names, dirs);
    const first = await pure(
      dir,
      ["--swarm"],
      "The tests in test/ fail: src/ has three independent modules with a bug each (duration, csv, lru). Fix the source, " +
        "not the tests, with one worker per module named after it, then run all the tests yourself.",
    );
    check(!first.error, first.error);
    check(first.workers.length === 3, `${first.workers.length} workers reported, not 3`);
    check(fixed(dir, names), "the tests still fail");
    if (first.error) return [first];
    const next = await pure(
      dir,
      ["--swarm"],
      "Send the existing worker csv a follow-up; start no new worker and read no files. Ask it to create notes.txt " +
        "holding only the name of the function it fixed, from what it remembers.",
    );
    check(!next.error, next.error);
    check(
      next.calls.some((c) => c.agent === "agent" && c.name === "send"),
      "the lead did not use send",
    );
    // From memory: the worker wrote it before it looked at anything. Reading the file back afterwards is fine.
    const its = next.calls.filter((c) => c.agent === "agent/csv");
    check(its[0]?.name === "write", `the worker did not write first: ${its.map((c) => c.name).join(", ") || "no calls"}`);
    check(!next.calls.some((c) => c.agent === "agent" && c.name === "write"), "the lead wrote the file itself");
    const notes = path.join(dir, "notes.txt");
    check(fs.existsSync(notes) && /parseLine/.test(fs.readFileSync(notes, "utf8")), "the worker did not write what it fixed");
    return [first, next];
  },
};

// The first words pick scenarios; from the first option on, it is for pure.
const argv = process.argv.slice(2);
const at = argv.findIndex((a) => a.startsWith("-"));
const extra = at < 0 ? [] : argv.slice(at);
const words = at < 0 ? argv : argv.slice(0, at);
const chosen = Object.entries(SCENARIOS).filter(([name]) => words.every((w) => name.includes(w)));
if (!chosen.length) {
  console.error(`no scenario matches; there are: ${Object.keys(SCENARIOS).join("; ")}`);
  process.exit(2);
}
const results = await Promise.all(
  chosen.map(async ([name, run]) => {
    const start = Date.now();
    const problems = [];
    const dirs = [];
    // One that breaks must not take the other's result with it.
    const runs = await run((ok, why) => void (ok || problems.push(why)), dirs).catch((err) => (problems.push(String(err)), []));
    const sum = (k) => runs.reduce((n, r) => n + (r.done?.usage[k] ?? 0), 0);
    const time = `${Math.round((Date.now() - start) / 1000)}s`;
    const input = sum("inputTokens") + sum("cacheWriteTokens");
    const tokens = `${input} new input, ${sum("cacheReadTokens")} cached, ${sum("outputTokens")} output tokens`;
    console.log(`${problems.length ? "FAIL" : "ok  "} ${name} · ${time} · ${tokens}`);
    for (const p of problems) console.log(`       ${p}`);
    if (problems.length) console.log(`       kept: ${dirs.join(", ")} (and .jsonl beside it)`);
    else for (const d of dirs) for (const f of [d, `${d}.jsonl`, `${d}.jsonl.swarm`]) remove(f);
    return !problems.length;
  }),
);
process.exit(results.every(Boolean) ? 0 : 1);

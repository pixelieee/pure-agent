// What the lead of a later session is told of the workers from before (session/swarm-earlier.ts), by the files they left.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { Swarm } from "../dist/session/swarm.js";
import { startedWorkers } from "../dist/session/swarm-earlier.js";
import { swarmFolder } from "../dist/session/swarm-mode.js";
import { api, client, jsonRun, tmp } from "./cli-harness.mjs";

const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
const task = { type: "user", content: "go" };
const said = (text, ...calls) => ({
  type: "model_response",
  message: {
    id: "m",
    role: "assistant",
    model: "m",
    stop_reason: calls.length ? "tool_use" : "end_turn",
    content: [{ type: "text", text }, ...calls],
    usage: { input_tokens: 1, output_tokens: 1 },
  },
});
const done = (result, stopReason = "end_turn") => ({ type: "done", result, stopReason, turns: 1, usage });
const write = (file) => ({ type: "tool_use", id: "1", name: "write", input: { path: file, content: "" } });
const wrote = { type: "tool_result", id: "1", name: "write", output: "ok", isError: false };
const report = (name, text) => `Worker ${name} finished (1 turn). Its last message:\n<report from="${name}">\n${text}\n</report>`;
const notice = (content) => ({ type: "notice", source: "swarm", content });

/** The files of a worker: what the swarm kept of it, and its log. */
function leave(dir, name, kept, ...log) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `w-${name}.json`), JSON.stringify({ name, role: "general", state: "done", tasks: 1, turns: 1, usage, ...kept }));
  fs.writeFileSync(path.join(dir, `w-${name}.jsonl`), log.map((e) => (typeof e === "string" ? e : `${JSON.stringify(e)}\n`)).join(""));
}
const swarmWith = (dir, past) => new Swarm({ dir, past, offered: () => [], roles: () => [], gate: () => "ask" });
const swarmOn = (dir, ...started) => swarmWith(dir, { started, others: false });
const names = (swarm) => swarm.list().map((w) => w.name);
/** What the lead is told of the one worker `a`. */
const told = (dir, ...lead) => swarmOn(dir, "a").earlier(lead).split("\n\n").slice(1).join("\n\n");

describe("the workers from before", () => {
  test("the lead is told how far each came, with the reports it never got", () => {
    const dir = path.join(tmp(), "swarm");
    assert.equal(swarmOn(dir).earlier([]), undefined);
    // pure was killed while a had just finished, b was at work, and after c's report had reached the lead.
    leave(dir, "a", { state: "working" }, task, said("port 4711"), done("port 4711"));
    const hurry = { type: "user", content: "hurry", steer: true, by: "user" };
    leave(dir, "b", { state: "working" }, task, said("I begin", write("b.txt")), wrote, hurry);
    leave(dir, "c", {}, task, said("c is ready"), done("c is ready"));
    const swarm = swarmOn(dir, "a", "b", "c");
    assert.deepEqual(
      swarm.list().map((w) => w.state),
      ["done", "stopped", "done"],
    );
    const [head, a, b, c] = swarm.earlier([notice(report("c", "c is ready"))]).split("\n\n");
    assert.match(head, /None of them is running now/);
    assert.equal(a, 'Worker a has finished. Its last message:\n<report from="a">\nport 4711\n</report>');
    assert.match(
      b,
      /^Worker b was stopped before it finished\. What it did after its last saved step is not known\. With write and edit it had changed "b\.txt";.*\n.*user told it.*\n.*\nhurry\n<\/user-message>\n.*\n<report from="b">\nI begin\n/,
    );
    assert.equal(c, "Worker c has finished; you had its report.");
  });

  test("a file that a worker was writing when pure was killed is told of", () => {
    const dir = path.join(tmp(), "swarm");
    leave(dir, "a", { state: "working" }, task, said("I begin", write("x.txt")));
    assert.match(told(dir), /still running then: a write of "x\.txt"/);
  });

  test("a conversation that is damaged says so, and the others are told of", () => {
    const dir = path.join(tmp(), "swarm");
    leave(dir, "a", {}, task, said("x"), done({ no: "text" }));
    leave(dir, "b", {}, "not json\n");
    leave(dir, "c", { state: "stopped" }, task, said("I begin", write("c.txt")), wrote, '{"type":"model_resp');
    leave(dir, "d", {}, task, said("ok"), done("ok"));
    const [, a, b, c, d] = swarmOn(dir, "a", "b", "c", "d").earlier([]).split("\n\n");
    for (const [name, text] of Object.entries({ a, b }))
      assert.equal(text, `Worker ${name} has ended. Its conversation can't be read: what it did is not known.`);
    assert.match(c, /^Worker c was stopped before it finished\. What it did after its last saved step is not known\. .* changed "c\.txt"/);
    assert.match(d, /^Worker d has finished\. /);
  });

  test("a limit, an error and an interrupt are told as such, with the files", () => {
    for (const [kept, end, how] of [
      [{}, done("half", "max_turns"), "stopped before it finished (max_turns)"],
      [{ state: "failed" }, { type: "failure", message: "no such\nmodel", retryable: false, time: 0 }, 'failed: "no such\\nmodel"'],
      [{ state: "stopped" }, done("half", "interrupted"), "was stopped before it finished"],
    ]) {
      const dir = path.join(tmp(), "swarm");
      leave(dir, "a", kept, task, said("half", write("a.txt")), wrote, end);
      const text = told(dir);
      assert.ok(text.startsWith(`Worker a ${how}. With write and edit it had changed "a.txt"; `), text);
      assert.match(text, /\nhalf\n<\/report>$/);
    }
  });

  test("a report counts as had by the task it was on, not by its words alone", () => {
    const dir = path.join(tmp(), "swarm");
    const one = [task, said("Done."), done("Done.")];
    leave(dir, "a", { tasks: 2 }, ...one, ...one);
    const first = notice(report("a", "Done."));
    assert.match(told(dir, first), /^Worker a has finished\. Its last message:\n/);
    assert.equal(told(dir, first, notice(told(dir, first))), "Worker a has finished; you had its report.");
    assert.equal(told(dir, notice(`${report("a", "Done.")}\n\n${report("a", "Done.")}`)), "Worker a has finished; you had its report.");
  });

  test("a task that was never saved is not taken for the one before it", () => {
    const dir = path.join(tmp(), "swarm");
    leave(dir, "a", { state: "working", tasks: 2 }, task, said("Done."), done("Done."));
    assert.equal(swarmOn(dir, "a").list()[0].state, "stopped");
    assert.equal(
      told(dir, notice(report("a", "Done."))),
      "Worker a was stopped before it finished. Its last task is not in its conversation: what it did on that is not known.",
    );
  });

  test("a worker that said nothing is told of until the lead's log is saved with that", () => {
    const dir = path.join(tmp(), "swarm");
    leave(dir, "a", { state: "stopped" }, task, done("", "interrupted"));
    const once = /^Worker a was stopped before it finished\. With write and edit it had changed no file;/;
    assert.match(told(dir), once);
    const swarm = swarmOn(dir, "a");
    const text = swarm.earlier([]);
    swarm.saved([task]);
    assert.match(told(dir), once);
    swarm.saved([task, notice(`Swarm mode is on.\n\n${text}`)]);
    assert.equal(told(dir), "Worker a was stopped before it finished; you had its report.");
  });

  test("a worker whose files are gone is told of once", () => {
    const dir = path.join(tmp(), "swarm");
    leave(dir, "a", {}, task, said("ok"), done("ok"));
    fs.writeFileSync(path.join(dir, "w-b.json"), "{");
    const text = swarmOn(dir, "a", "b", "c", "../no name").earlier([]);
    const [, a, b, c, ...more] = text.split("\n\n");
    assert.match(a, /^Worker a has finished/);
    for (const [name, line] of Object.entries({ b, c }))
      assert.equal(line, `Worker ${name} can't be reached any more: it never began, or its conversation is lost and what it did is not known.`);
    assert.deepEqual(more, []);
    assert.doesNotMatch(swarmOn(dir, "a", "b", "c").earlier([notice(text)]), /can't be reached/);
    assert.equal(swarmOn(dir, "b", "c").earlier([notice(text)]), undefined);
  });

  test("the others in a folder are the conversation's workers as well when the folder is its own", () => {
    const dir = path.join(tmp(), "swarm");
    for (const name of ["a", "b", "c"]) leave(dir, name, {}, task, said("ok"), done("ok"));
    assert.deepEqual(names(swarmWith(dir, { started: ["b"], others: true })), ["b", "a", "c"]);
    assert.deepEqual(names(swarmWith(dir, { started: ["b"], others: false })), ["b"]);

    // By how the conversation is kept, wherever that is.
    const store = { dir: path.join(dir, "store") };
    assert.deepEqual(swarmFolder({ id: "1", store }), { dir: path.join(store.dir, "1.swarm"), own: true });
    const file = path.join(store.dir, "1.jsonl");
    assert.deepEqual(swarmFolder({ file, id: null, store }), { dir: `${file}.swarm`, own: false });
    assert.equal(swarmFolder({ id: null, store }), undefined);
  });

  test("a worker is there when pure was killed while the step that started it went on, or before that was saved", async () => {
    // The lead starts w and runs a command in one step; the command goes on until the test ends it, or for 20 s.
    const command = "node -e \"setInterval(() => require('fs').existsSync('stop') && process.exit(), 50); setTimeout(process.exit, 20000)\"";
    const isLead = (b) => b.tools.some((t) => t.name === "stop");
    const step = [
      { id: "l1", name: "agent", input: { name: "w", task: "look" } },
      { id: "l2", name: "shell", input: { command } },
    ];
    let first;
    api.reply = (b) => {
      if (!isLead(b)) return { text: "port 4711" };
      if (first === null) first = JSON.stringify(b.messages);
      return first === undefined ? { tools: step } : { text: "ok" };
    };
    for (const [kept, stepSaved] of [
      [["--save"], false],
      [["--session", "run.jsonl"], false],
      [["--session", "run.jsonl"], true],
    ]) {
      const cwd = tmp();
      const env = { PURE_HOME: tmp() };
      first = undefined;
      const at = kept.map((a) => (a === "run.jsonl" ? path.join(cwd, a) : a));
      const c = await client(["-C", cwd, "--swarm", ...at], env);
      c.send({ type: "prompt", content: "go" });
      const { id } = await c.event("approval_request");
      c.send({ type: "approve", id, allow: true });
      await c.until((l) => l.event?.type === "subagent_end");
      c.kill("SIGKILL"); // at SIGTERM pure would still save the step
      await c.exited;
      fs.writeFileSync(path.join(cwd, "stop"), "");

      first = null;
      const saved = kept[0] === "--save";
      const home = saved ? env.PURE_HOME : cwd;
      const find = (test) =>
        path.join(
          home,
          fs.readdirSync(home, { recursive: true }).find((f) => test(path.basename(f))),
        );
      const log = find((f) => f.endsWith(".jsonl") && !f.startsWith("w-"));
      const [prompt, ...rest] = fs.readFileSync(log, "utf8").split(/(?<=\n)(?=\{"type":"model_response")/);
      assert.match(rest.join(""), /Started w/);
      if (!stepSaved) fs.writeFileSync(log, prompt);
      // With --session, only the workers that the log names are the conversation's.
      const known = saved || stepSaved;
      // Also while swarm mode is off.
      const again = await client(["-C", cwd, ...(saved ? ["-c"] : at)], env);
      const { workers } = await again.ask({ type: "workers" });
      await again.close();
      assert.deepEqual(
        workers.map((w) => w.name),
        known ? ["w"] : [],
      );
      await jsonRun(["-C", cwd, "--swarm", ...(saved ? ["-c"] : at), "go on"], env);
      assert.match(first, /turned on swarm mode/);
      if (known) assert.match(first, /Worker w has finished\. Its last message:.*port 4711/);
      else assert.doesNotMatch(first, /Worker w |workers from before/);
      const file = find((f) => f === "w-w.json");
      assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).reported, known ? 1 : undefined);
    }
  });

  test("the workers that a conversation started, by the lead's log", async () => {
    const call = (id, name, input) => ({ type: "tool_use", id, name, input });
    const result = (id, isError = false) => ({ type: "tool_result", id, name: "agent", output: "", isError });
    const log = [
      said(
        "",
        call("1", "agent", { name: "b", task: "x" }),
        call("2", "agent", { name: "a", task: "x" }),
        call("3", "agent", { name: "no", task: "x" }),
      ),
      result("1"),
      result("2"),
      result("3", true),
      said("", call("1", "send", { to: "c", name: "c" }), call("2", "agent", { agent: "explore", name: "d", task: "x" }), call("3", "agent", null)),
      result("1"),
      result("2"),
      result("3"),
    ];
    assert.deepEqual(startedWorkers(log), ["b", "a"]);

    const cwd = tmp();
    const dir = path.join(cwd, "run.jsonl.swarm");
    leave(dir, "a", {}, task, said("other words"), done("other words"));
    assert.deepEqual(swarmOn(dir).list(), []);
    let first;
    api.reply = (b) => ((first ??= JSON.stringify(b)), { text: "ok" });
    await jsonRun(["-C", cwd, "--swarm", "--session", path.join(cwd, "run.jsonl"), "go"], {});
    assert.match(first, /turned on swarm mode/);
    assert.doesNotMatch(first, /other words|workers from before/);
  });
});

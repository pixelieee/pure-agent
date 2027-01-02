// Turning a session's swarm on and off (session/swarm-mode.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { WORKER_REQUESTS } from "../dist/modes/rpc-workers.js";
import { AgentSession } from "../dist/session/agent-session.js";
import { SessionStore } from "../dist/session/store.js";
import { Swarm } from "../dist/session/swarm.js";
import { SWARM_NOTICE, SWARM_OFF } from "../dist/session/swarm-words.js";
import { WorkerFiles } from "../dist/session/swarm-files.js";
import { swarmFolder, SwarmMode } from "../dist/session/swarm-mode.js";
import { tmp } from "./cli-harness.mjs";

/** A mode whose swarm only counts how often it was closed, with the folders it was given and what the user was told. */
function setup() {
  const [dirs, told] = [[], []];
  const swarm = { closed: 0, close: async () => void swarm.closed++, earlier: () => undefined };
  const mode = new SwarmMode(
    (dir) => (dirs.push(dir), { swarm, tools: [] }),
    (text) => told.push(text),
  );
  return { mode, swarm, dirs, told };
}
const notice = (content) => ({ type: "notice", source: "swarm", content });
const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };

/** A worker's process: it saves its task at once and ends it at the message "end", or without one when the task is "quick". */
const WORKER = `const fs = require("fs");
  const say = (event) => console.log(JSON.stringify({ seq: 0, agent: "agent", time: 0, event }));
  const log = (event) => (fs.appendFileSync(process.argv[1], JSON.stringify(event) + "\\n"), say(event));
  const done = () => log({ type: "done", stopReason: "end_turn", turns: 1, result: "ok", usage: ${JSON.stringify(usage)} });
  require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
    const { type, content } = JSON.parse(l);
    log({ type: "user", content, ...(type === "steer" ? { steer: true } : {}) });
    if (content === "quick" || content === "end") done();
  });`;

const launch = (_role, file) => ({ command: process.execPath, args: ["-e", WORKER, file], env: process.env });
const role = { name: "general", description: "", source: "builtin" };
const makeSwarm = (dir, past) => ({
  swarm: new Swarm({ dir, past, offered: () => [role], roles: () => [role], launch, gate: () => "ask" }),
  tools: [],
});

/** A saved conversation, or one that goes on from the log `resume`, whose workers are such processes. */
function conversation(store, id, resume) {
  const text = { type: "text", text: "ok" };
  const answer = { id: "m", type: "message", role: "assistant", model: "m", content: [text], stop_reason: "end_turn", stop_sequence: null };
  const session = new AgentSession({
    agent: { cwd: store.cwd, tools: [] },
    provider: "openai",
    api: { name: "fake", sample: async () => ({ ...answer, usage: { input_tokens: 1, output_tokens: 1 } }) },
    providerWhy: "test",
    model: "m",
    effort: "high",
    compat: false,
    env: {},
    store,
    swarm: makeSwarm,
    ...(resume ? { resume: { log: resume, id, created: 1 } } : {}),
  });
  session.id = id;
  return session;
}

describe("SwarmMode", () => {
  test("a temporary folder that can't be removed is reported, and the mode is off all the same (#266)", async (t) => {
    const { mode, swarm, dirs, told } = setup();
    mode.start([]);
    assert.ok(!fs.existsSync(dirs[0]));
    const rm = t.mock.method(fs, "rmSync", () => {
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    });
    await mode.close();
    assert.equal(mode.off(), true);
    assert.deepEqual(told, [`the workers' conversations could not be removed (EBUSY): ${dirs[0]}`]);
    await mode.close();
    assert.equal(rm.mock.callCount(), 1, "it is not tried again");
    assert.deepEqual([mode.swarm, swarm.closed], [undefined, 1]);
  });

  test("the model hears of each change once, whether or not the notice before has reached the log (#266)", async () => {
    const { mode } = setup();
    mode.start([], { dir: "dir", own: true });
    assert.equal(mode.notice([]), SWARM_NOTICE);
    assert.equal(mode.notice([]), undefined);
    mode.off();
    assert.equal(mode.notice([]), SWARM_OFF);
    assert.equal(mode.notice([notice(SWARM_NOTICE)]), undefined);
    // Another conversation goes by its own log.
    mode.leave();
    assert.equal(mode.notice([notice(SWARM_NOTICE)]), SWARM_OFF);
    mode.leave();
    assert.equal(mode.notice([notice(SWARM_NOTICE), notice(SWARM_OFF)]), undefined);
    assert.equal(mode.notice([notice(SWARM_NOTICE), notice("Swarm mode is off now. In the words of an earlier version.")]), undefined);
  });

  test("a conversation that goes on as a new session has its workers there, also one that is at work", async (t) => {
    const [home, cwd] = [tmp(), tmp()];
    const store = new SessionStore(home, cwd);
    const session = conversation(store, "aaaaaaaa");
    await session.stream("start").result;
    session.save();
    const swarm = session.startSwarm();
    t.after(() => swarm.close());
    let saved;
    const slow = new Promise((resolve) => (saved = resolve));
    const emit = ({ agent, event }) => agent === "agent/b" && event.type === "user" && saved();
    const ctx = { agent: "agent", signal: new AbortController().signal, emit, attach: () => () => {} };
    swarm.start("a", "quick", undefined, ctx);
    await swarm.wait(ctx.signal);
    swarm.start("b", "slow", undefined, ctx);
    await slow;

    const other = new SessionStore(home, cwd);
    other.save("aaaaaaaa", [...other.load("aaaaaaaa"), { type: "user", content: "from another pure" }], "m", 1);
    const notes = [];
    session.notify = (text) => (notes.push(text), swarm.tell("b", "end")); // b ends after the move
    for await (const _ of session.stream("go on"));
    session.save();
    assert.equal(notes.length, 1);
    assert.notEqual(session.id, "aaaaaaaa");

    const later = new SessionStore(home, cwd);
    const again = conversation(later, session.id, later.load(session.id)).startSwarm();
    assert.deepEqual(
      again.list().map((w) => [w.name, w.state, w.tasks]),
      [
        ["a", "done", 1],
        ["b", "done", 1],
      ],
    );
    assert.deepEqual(
      again
        .filesOf("b")
        .log("b")
        .log.map((e) => e.content ?? e.result),
      ["slow", "end", "ok"],
    );
    // The other pure still has them.
    assert.deepEqual(
      conversation(later, "aaaaaaaa", later.load("aaaaaaaa"))
        .startSwarm()
        .list()
        .map((w) => w.name),
      ["a", "b"],
    );
  });

  test("a worker at work is read, and copied at a second move, from the files that its process writes", async (t) => {
    const store = { dir: tmp() };
    const [a, b, c] = ["aaaaaaaa", "bbbbbbbb", "cccccccc"].map((id) => swarmFolder({ id, store }));
    const mode = new SwarmMode(makeSwarm, assert.fail);
    const { swarm } = mode.start([], a);
    t.after(() => swarm.close()); // a worker left at work would keep this file from ending
    let heard;
    const next = () => new Promise((resolve) => (heard = resolve));
    const emit = ({ event }) => event.type === "user" && heard();
    const ctx = { agent: "agent", signal: new AbortController().signal, emit, attach: () => () => {} };
    let user = next();
    swarm.start("w", "slow", undefined, ctx);
    await user;
    mode.move([], a, b);
    user = next();
    swarm.tell("w", "more");
    await user;

    const said = (events) => events.map((e) => e.content ?? e.result);
    const open = () => said(WORKER_REQUESTS.open_worker.run({ session: { swarm } }, { type: "open_worker", name: "w" }).events);
    assert.deepEqual(open(), ["slow", "more"]);
    mode.move([], b, c);
    assert.deepEqual(said(new WorkerFiles(c.dir).log("w").log), ["slow", "more"]);
    swarm.tell("w", "end");
    await swarm.wait(ctx.signal);
    assert.deepEqual(said(new WorkerFiles(c.dir).log("w").log), ["slow", "more", "end", "ok"]);
    assert.deepEqual(open(), ["slow", "more", "end", "ok"]);
  });

  test("with the swarm off, the workers that the log has are copied; one that can't be is named to the user", (t) => {
    const { mode, told } = setup();
    const store = { dir: tmp() };
    const [from, to, next] = ["aaaaaaaa", "bbbbbbbb", "cccccccc"].map((id) => swarmFolder({ id, store }));
    fs.mkdirSync(from.dir);
    for (const name of ["a", "other"]) for (const ext of ["json", "jsonl"]) fs.writeFileSync(path.join(from.dir, `w-${name}.${ext}`), "");
    const call = { type: "tool_use", id: "1", name: "agent", input: { name: "a", task: "x" } };
    const log = [
      { type: "model_response", message: { content: [call] } },
      { type: "tool_result", id: "1", name: "agent", output: "Started a", isError: false },
    ];
    mode.move(log, from, to);
    assert.deepEqual(fs.readdirSync(to.dir).sort(), ["w-a.json", "w-a.jsonl"]);
    let error = Object.assign(new Error("full"), { code: "ENOSPC" });
    t.mock.method(fs, "readFileSync", () => {
      throw error;
    });
    mode.move(log, to, next);
    error = new Error("no code");
    mode.move(log, to, next);
    assert.deepEqual(
      told,
      ["ENOSPC", "no code"].map((why) => `worker a's conversation could not be copied to the new session (${why})`),
    );
  });
});

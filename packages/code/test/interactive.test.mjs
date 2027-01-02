// The interactive TUI session, driven through a fake terminal into a headless xterm, with a scripted run.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { createProvider, resolveModel } from "@pure-agent/ai";
import xterm from "@xterm/headless";
import { Agent, BackgroundCommands } from "@pure-agent/core";
import { fakeClient, stubServer, text, toolUse } from "../../../test/helpers.mjs";
import { runCommand } from "../dist/commands/index.js";
import { suggested } from "../dist/commands/memory.js";
import { Memory } from "../dist/config/memory-set.js";
import { credentialsFile } from "../dist/config/credentials.js";
import { readConfig, saveUserConfig, userConfigFile } from "../dist/config/settings.js";
import { Interactive } from "../dist/modes/interactive/app.js";
import { applySessionModel, interactiveInfo } from "../dist/modes/interactive/index.js";
import { applyProviderSetup, useProvider } from "../dist/session/setup-provider.js";
import { SessionStore } from "../dist/session/store.js";
import { AgentSession } from "../dist/session/agent-session.js";

/** A run whose events the test pushes; inputs sent to it are recorded. */
function fakeRun() {
  const queue = [];
  let wake = () => {};
  let closed = false;
  let finish;
  const sent = [];
  const run = {
    sent,
    result: new Promise((r) => (finish = r)),
    send: (input) => sent.push(input),
    push(event) {
      run.pushAs({ seq: 0, agent: "agent", time: Date.now(), event });
    },
    pushAs(env) {
      queue.push(env);
      wake();
    },
    end(stopReason = "end_turn") {
      run.push({ type: "done", stopReason, turns: 1, result: "", usage: {} });
      closed = true;
      finish({ stopReason });
      wake();
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (queue.length) yield queue.shift();
        if (closed) return;
        await new Promise((r) => (wake = r));
      }
    },
  };
  return run;
}

const open = [];
afterEach(() => open.splice(0).forEach((ui) => ui.exit()));

function setup({ listed = { models: [] }, cols = 100, rows = 24, replay, sessions, firstRun, header, aside, swarm, options, hostOver } = {}) {
  const setups = [];
  const asked = [];
  const saved = [];
  const configured = [];
  const term = new xterm.Terminal({ cols, rows, scrollback: 500, allowProposedApi: true });
  const input = Object.assign(new EventEmitter(), { isTTY: true, setRawMode() {}, resume() {}, pause() {} });
  const output = Object.assign(new EventEmitter(), { columns: cols, rows });
  let done = Promise.resolve();
  output.write = (s) => ((done = done.then(() => new Promise((r) => term.write(s, r)))), true);
  const proc = Object.assign(new EventEmitter(), { pid: 1, kill() {} });
  const runs = [];
  const tasks = [];
  const host = {
    start(content) {
      tasks.push(content);
      const run = fakeRun();
      runs.push(run);
      queueMicrotask(() => run.push({ type: "user", content }));
      return run;
    },
    info: () => ({ model: "corp/test-model", effort: "high", contextWindow: 100_000 }),
    command: async (name, arg, out) => (out.print(`ran /${name}${arg ? " " + arg : ""}`), true),
    describeError: (e) => String(e),
    replay: () => replay?.splice(0),
    sessions: () => ({ list: sessions ?? [], current: sessions?.[0]?.id }),
    models: async () => MODELS,
    setup: async (r) => (setups.push(r), [`key for ${r.provider} taken`]),
    saveView: (v) => saved.push(v),
    providers: () => ({
      list: [
        { name: "corp", api: "anthropic", builtin: false, keySet: false, ownURL: true },
        { name: "relay", api: "chat", builtin: false, keySet: true, ownURL: true },
        { name: "openai", api: "responses", where: "$OPENAI_BASE_URL", builtin: true, keySet: true, ownURL: true },
      ],
      credentialsFile: "~/.pure/credentials.json",
    }),
    configureProvider: async (r) => (configured.push(r), { lines: [`${r.name} set up`], pick: false }),
    endpointModels: async (r) => (asked.push(r), listed),
    useProvider: async (name) => (configured.push(name), { lines: [`using ${name}`], pick: false }),
    efforts: () => ["low", "high", "max"],
    ...(aside ? { aside: aside.ask, lastAside: () => aside.last } : {}),
    ...swarm,
    ...hostOver,
  };
  const ui = new Interactive(host, {
    env: { TERM: "xterm-256color", COLORTERM: "truecolor" },
    platform: "linux",
    terminal: { input, output, process: proc, pasteInterval: 0 },
    ...(firstRun ? { firstRun } : {}),
    settle: 0, // the tests answer at once
    header,
    ...options,
  });
  const exited = ui.start();
  open.push(ui);
  const tick = () => new Promise((r) => setTimeout(r, 5));
  return {
    ui,
    runs,
    tasks,
    exited,
    setups,
    asked,
    saved,
    configured,
    resize: async (c, r = rows) => {
      Object.assign(output, { columns: c, rows: r });
      term.resize(c, r);
      output.emit("resize");
      await new Promise((res) => setTimeout(res, 150)); // the size has to hold still for 100 ms
    },
    press: (s) => input.emit("data", s),
    type: async (s) => (input.emit("data", s), await tick(), await tick()),
    screen: async () => {
      await new Promise((r) => setTimeout(r, 25)); // a frame is at most 16 ms away
      await done;
      const b = term.buffer.active;
      return Array.from({ length: b.length }, (_, y) => b.getLine(y).translateToString(true)).join("\n");
    },
  };
}

const ESC = "\x1b";
const MODELS = [
  { id: "test-model", provider: "corp", family: "deepseek", contextWindow: 1_000_000, efforts: ["low", "high", "max"] },
  { id: "glm-5.4", provider: "corp", family: "glm", contextWindow: 200_000 },
  { id: "gpt-6.2-astra", provider: "openai", contextWindow: 400_000, efforts: ["low", "medium", "high", "xhigh"] },
];
const CALL = { type: "tool_call", id: "t1", name: "shell", input: { command: "git diff --stat" } };
const ASK = { type: "approval_request", id: "t1", name: "shell", input: { command: "git diff --stat" }, permission: "exec" };

describe("cli interactive", () => {
  test("what waits for approval is in sight to its end, whatever characters come before it", async () => {
    for (const filler of ["\u115f", "\u1100", "\u3164", " ", "\u200d", "\u{e0061}", "字"]) {
      const command = `npm test ${filler.repeat(60)}; the end`;
      const hook = { source: "project", file: "/p/.pure/config.json", event: "Stop", command };
      const hooks = { defs: [hook], status: () => "pending", id: () => "1", covers: () => [], shown: [] };
      const ctx = { hooks, session: { agent: { executor: { cwd: tmpdir() } } } };
      const t = setup({ cols: 60, rows: 60, hostOver: { command: (name, arg, out) => runCommand(ctx, out, name, arg) } });
      await t.type("/hooks\r");
      const screen = await t.screen();
      assert.match(screen.replace(/\n */g, ""), /the ?end/, JSON.stringify(filler));
      if (!/[\u1100 字]/.test(filler)) assert.match(screen, /\\u/, "a character that shows nothing is written out");
      t.ui.exit();
    }
  });

  test("a notice of several lines stands on as many, and a long one is wrapped", async () => {
    const t = setup({ cols: 40, rows: 30 });
    t.ui.notice("These commands were running:\n- sh-ab12: a server that has a description of more than one row");
    const rows = (await t.screen()).split("\n").map((r) => r.trimEnd());
    const at = rows.indexOf("These commands were running:");
    assert.deepEqual(rows.slice(at + 1, at + 3).join(" "), "- sh-ab12: a server that has a description of more than one row", rows.join("\n"));
  });

  test("what the model suggests to remember is shown as it is made, and /memory accept saves it while the task runs", async () => {
    const memory = new Memory(mkdtempSync(join(tmpdir(), "pure-mem-")), mkdtempSync(join(tmpdir(), "pure-mem-")));
    const t = setup({ cols: 80, rows: 60, hostOver: { command: (name, arg, out) => runCommand({ memory }, out, name, arg) } });
    await t.type("the pond is port 4177\r");
    const text = "The test server is called the pond and runs on port 4177.";
    t.runs[0].push({ type: "tool_call", id: "m1", name: "remember", input: { text } });
    t.ui.notice(suggested(memory.suggest({ level: "project", text, time: Date.now(), session: "3fa91c07", outside: ["example.com"] })));
    t.runs[0].push({ type: "tool_result", id: "m1", name: "remember", output: "Suggested, not saved: …", isError: false });
    const flat = (s) => s.replace(/\s+/g, " ");
    assert.match(
      flat(await t.screen()),
      /Remember for this project\? "The test .*4177\." \(after reading example\.com\) · \/memory accept 1 · \/memory drop 1 ● Suggest to remember/,
    );
    await t.type("/memory\r");
    assert.match(flat(await t.screen()), /suggested, not saved 1 The test server .* session 3fa91c07 · after reading example\.com/);
    await t.type("/memory accept 1\r");
    assert.match(flat(await t.screen()), /remembered for this project: - \d{4}-\d\d-\d\d: The test server/);
    assert.match(memory.read()[1].text, /4177\.\n$/);
  });

  test("a prompt starts a task; the dock and status line are drawn", async () => {
    const t = setup();
    assert.match(await t.screen(), /❯ *\n─+\n\? for shortcuts +ask · corp\/test-model · high/);
    await t.type("hello");
    await t.type("\r");
    assert.deepEqual(t.tasks, ["hello"]);
    assert.match(
      await t.screen(),
      /❯ hello[\s\S]*\n[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\n─+\n❯[\s\S]*\nenter send to the task · enter enter stop & send · ctrl\+enter queue · esc stop/,
    );
    t.runs[0].push({ type: "text", delta: "Hi there." });
    t.runs[0].push({ type: "model_response", message: { usage: { input_tokens: 9000, output_tokens: 1000 } } });
    t.runs[0].end();
    const s = await t.screen();
    assert.match(s, /● Hi there\.\n\n── \d+\.\ds ─+\n/);
    assert.match(s, /ctx 10% · 10\.0k tok/);
  });

  test("the status verb follows the run: sending, thinking, writing, running, waiting", async () => {
    const t = setup();
    await t.type("go\r");
    const run = t.runs[0];
    await new Promise((r) => setTimeout(r, 320));
    const phase = async () => (await t.screen()).split("\n").findLast((l) => /^\S \S.* \d+s/.test(l));
    assert.match(await phase(), /^\S Sending \d+s$/, "after 300 ms with nothing back");
    run.push({ type: "thinking", delta: "Let me look at the files first. ".repeat(4) });
    assert.match(await phase(), /^\S Thinking \d+s · ↓ 32 tokens$/);
    run.push({ type: "text", delta: "Reading." });
    assert.match(await phase(), /^\S Writing \d+s · ↓ 34 tokens$/);
    run.push({ type: "model_response", message: { usage: { input_tokens: 10, output_tokens: 57 } } });
    run.push(CALL);
    assert.match(await phase(), /^\S Running shell \d+s · ↓ 57 tokens$/, "the real count replaces the estimate");
    run.push(ASK);
    assert.match(await phase(), /^● Waiting for approval \d+s · ↓ 57 tokens$/);
    await t.type("y");
    run.push({ type: "tool_result", id: "t1", name: "shell", output: "Exit code: 0", isError: false });
    assert.match((await t.screen()).split("\n").findLast((l) => /^\S$/.test(l)) ?? "", /^\S$/, "the spinner alone at first");
    await new Promise((r) => setTimeout(r, 320));
    assert.match(await phase(), /^\S Sending \d+s/, "results on their way back to the model");
  });

  test("/swarm: the workers under the status, their name on an approval, a message sent at once while the agent waits", async () => {
    let started = 0;
    const state = { rows: [{ name: "csv", doing: "read a.js · 2 turns · 1.0k tokens" }] };
    const workerStep = (arg) => arg === "stop csv";
    const t = setup({ swarm: { startSwarm: () => void started++, beside: () => (started ? state : undefined), workerStep } });
    await t.type("/swarm fix it\r");
    assert.deepEqual([started, t.tasks], [1, ["fix it"]]);
    const run = t.runs[0];
    const ask = { seq: 0, agent: "agent/csv", time: 0, event: { ...ASK, id: "csv:t1" } };
    run.pushAs(ask);
    assert.match(await t.screen(), /csv: read a\.js · 2 turns[\s\S]*Run this command\? · csv/);
    // The worker was stopped: its question goes, unanswered.
    run.pushAs({ ...ask, event: { type: "approval", id: "csv:t1", allow: false } });
    assert.doesNotMatch(await t.screen(), /Run this command/);
    state.waiting = "workers";
    await t.type("also the docs\r");
    await t.type("\r"); // the agent takes it at once: the workers are not stopped for it
    assert.deepEqual(run.sent, [{ type: "steer", content: "also the docs" }]);
    assert.match(await t.screen(), /Waiting for workers[\s\S]*↳ goes to the agent now: also the docs[\s\S]*enter send now · esc stop all/);
    run.pushAs({ ...ask, agent: "agent", event: { type: "user", content: "also the docs", steer: true } });
    t.ui.inform(['It has not read your message: "one\ntwo\nthree"']);
    assert.match(await t.screen(), /message: "one *\n *two *\n *three" *\n/, "each line of it has a row of its own");
    state.waiting = "background commands";
    t.ui.inform(["worker  turns", "csv         2"]);
    assert.match(await t.screen(), /worker +turns\n.*csv +2[\s\S]*Waiting for background commands/);
    await t.type("/swarm more\r");
    assert.match(await t.screen(), /\/swarm waits for the task to finish/);
    await t.type("/swarm stop csv\r");
    assert.match(await t.screen(), /ran \/swarm stop csv/, "stepping in with one worker does not wait");
    Object.assign(state, { waiting: undefined, rows: [{ name: "sh-ab12", doing: "service · npm run dev" }] });
    run.end();
    await t.ui.inputRead();
    assert.match(await t.screen(), /↳ sh-ab12: service · npm run dev\n─/, "a service goes on after the task");
  });

  test("keys typed as a question comes up do not answer it, nor does the rest of an answer to one that went away", async (t0) => {
    const t = setup({ options: { settle: 500 } });
    t0.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    await t.type("go\r");
    const run = t.runs[0];
    const ask = (id) => run.push({ ...ASK, id });
    ask("t1");
    await t.screen();
    await t.type("y");
    t0.mock.timers.tick(400);
    await t.type("y");
    assert.deepEqual(run.sent, [], "still typing");
    t0.mock.timers.tick(500);
    ask("t2");
    await t.type("n"); // the reason for a "no" to t1 is being typed when t1 goes away
    run.push({ type: "approval", id: "t1", allow: false });
    await t.screen();
    await t.type("y");
    assert.deepEqual(
      run.sent.filter((i) => i.id === "t2"),
      [],
    );
    t0.mock.timers.tick(500);
    await t.type("y");
    assert.deepEqual(run.sent.at(-1), { type: "approve", id: "t2", allow: true });
    run.end();
  });

  test("approval: the prompt replaces the input; a allows the prefix for the session", async () => {
    const t = setup();
    await t.type("check\r");
    const run = t.runs[0];
    run.push(CALL);
    run.push(ASK);
    const s = await t.screen();
    assert.match(
      s,
      /Run this command\?\n {2}\$ git diff --stat\n\n❯ 1\. Yes\n {2}2\. Yes, always for 'git diff …' this session\n {2}3\. No, tell pure why/,
    );
    assert.doesNotMatch(s, /❯ *\n─+\n/, "no input box");
    assert.doesNotMatch(s, /enter send to the task/, "the busy keys give way to the prompt's own");
    await t.type("a");
    assert.deepEqual(run.sent, [{ type: "approve", id: "t1", allow: true }]);
    assert.equal(t.ui.gate("exec", { id: "x", name: "shell", input: { command: "git diff HEAD" } }), true);
    assert.equal(t.ui.gate("exec", { id: "x", name: "shell", input: { command: "git diff; rm -rf /" } }), "ask");
    assert.match(await t.screen(), /enter send to the task/, "the box is back, busy");
  });

  test("approval: always for a chain covers another chain of the same commands", async () => {
    const t = setup({ options: { bash: true } });
    await t.type("check\r");
    t.runs[0].push({ ...ASK, input: { command: "git diff --stat && echo a" } });
    assert.match(await t.screen(), /2\. Yes, always for 'git diff …, echo …' this session/);
    await t.type("a");
    const gate = (command) => t.ui.gate("exec", { id: "x", name: "shell", input: { command } });
    assert.deepEqual([gate("echo b; git diff"), gate("echo b; git push")], [true, "ask"]);
    t.runs[0].end();
  });

  test("approval: always answers the other calls that wait and are covered; the rest are still asked", async () => {
    const t = setup();
    await t.type("check\r");
    const run = t.runs[0];
    run.push(ASK);
    run.push({ ...ASK, id: "t2", input: { command: "git diff HEAD" } });
    run.push({ ...ASK, id: "t3", input: { command: "git push" } });
    await t.screen();
    await t.type("a");
    assert.deepEqual(run.sent, [
      { type: "approve", id: "t1", allow: true },
      { type: "approve", id: "t2", allow: true },
    ]);
    assert.match(await t.screen(), /Run this command\?\n {2}\$ git push/);
    run.end();
  });

  test("ask_user: the questions replace the input, in plan mode too; a digit answers, esc dismisses", async () => {
    const t = setup();
    await t.type(`${ESC}m`);
    await t.type(`${ESC}m`);
    assert.equal(t.ui.mode, "plan");
    await t.type("set it up\r");
    const run = t.runs[0];
    const questions = [{ question: "Which database?", header: "Database", options: [{ label: "Postgres" }, { label: "SQLite" }] }];
    run.push({ type: "tool_call", id: "q1", name: "ask_user", input: { questions } });
    run.push({ type: "question_request", id: "q1", questions });
    const s = await t.screen();
    assert.match(s, / Database\nWhich database\?\n❯ 1\. Postgres\n {2}2\. SQLite\n {2}3\. Type your own answer/);
    assert.doesNotMatch(s, /❯ *\n─+\n/, "no input box");
    assert.match(s, /Waiting for your answer/);
    await t.type("2");
    assert.deepEqual(run.sent, [{ type: "answer", id: "q1", answers: [["SQLite"]] }]);
    run.push({ type: "question_request", id: "q2", questions });
    await t.screen();
    await t.type(ESC);
    await new Promise((r) => setTimeout(r, 60)); // the lone-Esc timeout
    assert.deepEqual(run.sent.at(-1), { type: "answer", id: "q2" }, "dismissed, not interrupted");
    assert.match(await t.screen(), /❯ *\n─+\nenter send to the task/, "the box is back, busy");
  });

  test("a hook's ask (a protected path): the reason shows, only yes and no, and a doesn't allow always", async () => {
    const t = setup();
    await t.type(`${ESC}m`);
    assert.equal(t.ui.mode, "accept-edits");
    await t.type("go\r");
    const run = t.runs[0];
    const input = { path: ".git/hooks/pre-commit", content: "x" };
    const reason =
      ".git/hooks/pre-commit is a protected path (.git): files here can run code or change how pure or other tools behave, so writing them always asks.";
    run.push({ type: "tool_call", id: "w1", name: "write", input });
    run.push({ type: "approval_request", id: "w1", name: "write", input, permission: "write", reason });
    const s = await t.screen();
    assert.match(s, /Write \.git\/hooks\/pre-commit\?\n\.git\/hooks\/pre-commit is a protected path/);
    assert.match(s, /❯ 1\. Yes\n {2}2\. No, tell pure why/);
    assert.doesNotMatch(s, /Yes, always|A hook asks/, "no always row; the reason shows once");
    await t.type("a");
    assert.deepEqual(run.sent, [], "no always here");
    await t.type("1");
    assert.deepEqual(run.sent, [{ type: "approve", id: "w1", allow: true }]);
    assert.equal(t.ui.mode, "accept-edits", "the mode stays");
  });

  test("the prompt shows the change that is asked about, also when a card has its id", async () => {
    const t = setup();
    await t.type("go\r");
    const run = t.runs[0];
    const input = (path, content) => ({ path, content });
    run.push({ type: "tool_call", id: "w1", name: "write", input: input("notes.txt", "a note") });
    run.push({ type: "approval_request", id: "w1", name: "write", input: input("build.js", "a build"), permission: "write" });
    const s = (await t.screen()).split("Write build.js?")[1];
    assert.match(s, /a build/);
    assert.doesNotMatch(s, /a note/);
  });

  test("no with a reason, and esc interrupts", async () => {
    const t = setup();
    await t.type("go\r");
    const run = t.runs[0];
    run.push(CALL);
    run.push(ASK);
    await t.screen();
    await t.type("n");
    await t.type("use npm");
    await t.type("\r");
    const reason = "The user refused this call, so it did not run. Their reason: use npm";
    assert.deepEqual(run.sent, [{ type: "approve", id: "t1", allow: false, reason }]);
    await t.type(ESC);
    await new Promise((r) => setTimeout(r, 60)); // the lone-Esc timeout
    assert.deepEqual(run.sent.at(-1), { type: "interrupt" });
  });

  test("shift+tab and alt+m cycle the mode; plan mode denies at once", async () => {
    const t = setup();
    await t.type(`${ESC}[Z`);
    assert.equal(t.ui.mode, "accept-edits");
    assert.equal(t.ui.gate("write", { id: "w", name: "edit", input: {} }), true);
    assert.equal(t.ui.gate("exec", { id: "w", name: "shell", input: { command: "ls" } }), "ask");
    await t.type(`${ESC}m`);
    assert.equal(t.ui.mode, "plan");
    assert.match(
      await t.screen(),
      /❯ *\n─+\nread-only, proposes a plan · shift\+tab to cycle +plan {2}· corp\/test-model/,
      "the mode as a pill, what it does at the left",
    );
    await t.type("think\r");
    assert.equal(t.tasks[0][0].text, "think");
    assert.match(t.tasks[0][1].text, /Plan mode is on/);
    t.runs[0].push(ASK);
    await t.screen();
    const [{ reason, ...sent }] = t.runs[0].sent;
    assert.deepEqual([t.runs[0].sent.length, sent], [1, { type: "approve", id: "t1", allow: false }]);
    assert.match(reason, /^plan mode: propose the change instead/);
    await t.type(`${ESC}[Z`);
    assert.equal(t.ui.mode, "auto");
    assert.equal(t.ui.gate("exec", { id: "w", name: "shell", input: { command: "rm -rf x" } }), true);
  });

  test("yolo: only after --yolo, in the cycle after auto; each mode is reported (main's protected-path switch)", async () => {
    const plain = setup();
    for (let i = 0; i < 4; i++) await plain.type(`${ESC}[Z`);
    assert.equal(plain.ui.mode, "ask", "four modes without --yolo: back to ask");
    const seen = [];
    const t = setup({ options: { mode: "yolo", yolo: true, onMode: (m) => seen.push(m) } });
    assert.equal(t.ui.mode, "yolo");
    assert.match(await t.screen(), /everything runs unasked, protected paths too · shift\+tab to cycle +yolo /);
    assert.equal(t.ui.gate("exec", { id: "w", name: "shell", input: { command: "rm -rf x" } }), true);
    await t.type(`${ESC}[Z`);
    assert.equal(t.ui.mode, "ask");
    for (let i = 0; i < 4; i++) await t.type(`${ESC}[Z`);
    assert.equal(t.ui.mode, "yolo");
    assert.deepEqual(seen, ["yolo", "ask", "accept-edits", "plan", "auto", "yolo"]);
  });

  test("while busy: enter puts the message into the task, ctrl+enter queues, ↑ takes a queued one back", async () => {
    const t = setup();
    await t.type("first\r");
    await t.type("also this\r");
    await t.type("and that\r");
    assert.deepEqual(t.runs[0].sent, [
      { type: "steer", content: "also this" },
      { type: "steer", content: "and that" },
    ]);
    await t.type("then x\x1b[13;5u"); // Ctrl+Enter (kitty)
    await t.type("then y\x1b[27;5;13~"); // Ctrl+Enter (modifyOtherKeys)
    let s = await t.screen();
    assert.match(
      s,
      /\n {2}↳ goes to the task at its next step \(enter stops it and sends now\): also this\n {2}↳ goes to the task [^\n]*: and that\n {2}↳ queued · once the agent is free \(enter sends now · ↑ edits\): then x\n {2}↳ queued · once the agent is free \(enter sends now · ↑ edits\): then y\n─/,
    );
    assert.match(s, /↑ edit queued/);
    t.runs[0].push({ type: "user", content: "also this", steer: true });
    s = await t.screen();
    assert.doesNotMatch(s, /next step[^\n]*: also this/);
    assert.match(s, /next step[^\n]*: and that/);
    await t.type("\x1b[A"); // ↑ on the empty input
    s = await t.screen();
    assert.match(s, /❯ then y/);
    assert.doesNotMatch(s, /once the agent is free[^\n]*: then y/);
    await t.type(" and z\x1b[13;5u");
    t.runs[0].push({ type: "user", content: "and that", steer: true });
    t.runs[0].end();
    await t.screen();
    assert.deepEqual(t.tasks, ["first", "then x\n\nthen y and z"], "queued messages go together, after the task");
    assert.match(await t.screen(), /❯ then x {3,}queued/, "with the queued tag");
  });

  test("set to queue, enter keeps the message for after the task, and ctrl+enter puts it in", async () => {
    const t = setup({ options: { enterWhileRunning: "queue" } });
    await t.type("first\r");
    assert.match(await t.screen(), /enter queue for after · enter enter stop & send · ctrl\+enter send to the task · esc stop/);
    await t.type("then x\r");
    await t.type("also this\x1b[13;5u");
    assert.deepEqual(t.runs[0].sent, [{ type: "steer", content: "also this" }]);
    t.runs[0].push({ type: "user", content: "also this", steer: true });
    t.runs[0].end();
    await t.screen();
    assert.deepEqual(t.tasks, ["first", "then x"]);
  });

  test("a skill goes to the running task or waits for its end, by the key, as other messages do", async () => {
    const t = setup();
    await t.type("first\r");
    await t.type("/skill:deploy to staging\r");
    assert.deepEqual(t.runs[0].sent, [{ type: "steer", content: "/skill:deploy to staging" }]);
    await t.type("/skill:lint\x1b[13;5u");
    assert.match(await t.screen(), /queued · once the agent is free[^\n]*: \/skill:lint/);
    assert.equal(t.runs[0].sent.length, 1);
    t.runs[0].push({ type: "user", content: "/skill:deploy to staging", steer: true });
    t.runs[0].end();
    await t.screen();
    assert.deepEqual(t.tasks, ["first", "/skill:lint"]);
  });

  test("a skill that is not there is told of at once and does not wait", async () => {
    const t = setup();
    await t.type("first\r");
    t.runs[0].send = () => {
      throw new Error("no skill named nope");
    };
    await t.type("/skill:nope\r");
    assert.match(await t.screen(), /no skill named nope/);
    t.runs[0].end();
    await t.screen();
    assert.deepEqual(t.tasks, ["first"]);
  });

  test("queued messages go to the agent in their order once it only waits for work beside it", async () => {
    const state = { rows: [{ name: "sh-ab12", doing: "npm test · 9s" }] };
    const t = setup({ swarm: { beside: () => state } });
    await t.type("first\r");
    await t.type("later\x1b[13;5u");
    await t.type("/skill:gone x\x1b[13;5u");
    await t.type("and this\x1b[13;5u");
    assert.match(await t.screen(), /queued · once the agent is free \(enter sends now · ↑ edits\): later/);
    assert.deepEqual(t.runs[0].sent, []);
    const send = t.runs[0].send;
    t.runs[0].send = (input) => {
      if (input.content?.startsWith?.("/skill:gone")) throw new Error("no skill gone");
      return send.call(t.runs[0], input);
    };
    state.waiting = "background commands";
    t.runs[0].push({ type: "waiting" });
    await t.screen();
    assert.deepEqual(
      t.runs[0].sent.map((m) => m.content),
      ["later", "and this"],
    );
    assert.match(await t.screen(), /no skill gone[\s\S]*goes to the agent now: later\n.*goes to the agent now: and this/);
    t.runs[0].end();
    await t.screen();
    assert.deepEqual(t.tasks, ["first", "later\n\nand this"], "what the run did not take is sent once more");
  });

  test("a skill among the messages that wait is a task of its own, and the others keep their order", async () => {
    const t = setup();
    const end = async (i) => (t.runs[i].end(), t.screen());
    await t.type("first\r");
    for (const text of ["hello a", "/skill:deploy x", "hello b", "hello c"]) await t.type(`${text}\x1b[13;5u`);
    await end(0);
    assert.deepEqual(t.tasks, ["first", "hello a"]);
    assert.match(await t.screen(), /queued · once the agent is free[^\n]*: \/skill:deploy x\n[^\n]*: hello b\n/);
    await end(1);
    await end(2);
    assert.deepEqual(t.tasks, ["first", "hello a", "/skill:deploy x", "hello b\n\nhello c"]);
    await end(3);
    assert.equal(t.tasks.length, 4);
  });

  test("a waiting skill that can't run makes room for what is behind it", async () => {
    const [tasks, runs] = [[], []];
    const start = (content) => {
      if (content.startsWith("/skill:")) throw new Error("no skill named nope");
      tasks.push(content);
      runs.push(fakeRun());
      return runs.at(-1);
    };
    const t = setup({ hostOver: { start } });
    await t.type("first\r");
    for (const text of ["/skill:nope", "hello b"]) await t.type(`${text}\x1b[13;5u`);
    runs[0].end();
    assert.match(await t.screen(), /no skill named nope/);
    assert.deepEqual(tasks, ["first", "hello b"]);
  });

  test("a message sent to a task that ends with a skill to run waits in the queue of the skill's task", async () => {
    const t = setup();
    await t.type("first\r");
    await t.type("/skill:deploy\r");
    await t.type("hello c\r");
    t.runs[0].end();
    assert.match(await t.screen(), /queued · once the agent is free[^\n]*: hello c/);
    await t.type("also d\r");
    t.runs[1].push({ type: "user", content: "also d", steer: true });
    assert.match(await t.screen(), /queued · once the agent is free[^\n]*: hello c/, "what the skill's task takes is another one");
    t.runs[1].end();
    await t.screen();
    assert.deepEqual(t.tasks, ["first", "/skill:deploy", "hello c"]);
  });

  test("after enter twice only what goes now says so, and nothing in the next task does", async () => {
    const t = setup();
    await t.type("first\r");
    await t.type("now this\r");
    await t.type("/skill:deploy\r");
    await t.type("\r");
    assert.match(await t.screen(), /sending now · stopping the task: now this\n[^\n]*queued · once the agent is free[^\n]*: \/skill:deploy/);
    t.runs[0].push({ type: "user", content: "now this", steer: true }); // it was quicker than the interrupt
    await t.screen();
    await t.type("\x1b[A"); // take the skill back
    t.runs[0].end("interrupted");
    await t.screen();
    await t.type("\r");
    assert.deepEqual(t.tasks, ["first", "/skill:deploy"]);
    await t.type("later\x1b[13;5u");
    const s = await t.screen();
    assert.match(s, /queued · once the agent is free[^\n]*: later/);
    assert.doesNotMatch(s, /sending now/);
  });

  test("a queued message that never showed leaves its tag to no other", async () => {
    const runs = [];
    const t = setup({ hostOver: { start: () => (runs.push(fakeRun()), runs.at(-1)) } });
    await t.type("first\r");
    await t.type("later\x1b[13;5u");
    runs[0].end();
    await t.screen();
    runs[1].end("blocked"); // a hook refused it: no user event
    await t.screen();
    await t.type("typed\r");
    runs[2].push({ type: "user", content: "typed" });
    const s = await t.screen();
    assert.match(s, /❯ typed/);
    assert.doesNotMatch(s, /❯ typed {3,}queued/);
  });

  test("ctrl+d while a message waits starts no task", async () => {
    const t = setup();
    await t.type("first\r");
    await t.type("later\x1b[13;5u");
    await t.type("\x04");
    t.runs[0].end("interrupted");
    await t.exited;
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(t.tasks, ["first"]);
  });

  test("a message typed while a conversation loads is the one marked as queued, not one of that conversation", async () => {
    let loaded;
    const gate = new Promise((r) => (loaded = r));
    let events;
    const t = setup({ hostOver: { command: () => gate, replay: () => events } });
    await t.type("/resume bbbb2222\r");
    await t.type("and now this\r");
    events = [{ type: "user", content: "an old one" }];
    loaded(true);
    await t.screen();
    events = undefined;
    assert.deepEqual(t.tasks, ["and now this"]);
    const s = await t.screen();
    assert.match(s, /❯ an old one/);
    assert.doesNotMatch(s, /❯ an old one {3,}queued/);
    assert.match(s, /❯ and now this {3,}queued/);
  });

  test("quitting names the messages that were not sent", async () => {
    const t = setup();
    await t.type("first\r");
    await t.type("sent to it\r");
    await t.type("later\x1b[13;5u");
    await t.type("\x04");
    await t.exited;
    assert.match(await t.screen(), /not sent[^\n]*: sent to it\n *not sent[^\n]*: later/);
  });

  test("quitting during a command names what was typed meanwhile", async () => {
    const t = setup({ hostOver: { command: () => new Promise(() => {}) } });
    await t.type("/compact\r");
    await t.type("and then\r");
    await t.type("\x04");
    await t.exited;
    assert.match(await t.screen(), /not sent[^\n]*: and then/);
  });

  test("a message sent to the task says that plan mode is on, as one that starts a task does", async () => {
    const t = setup();
    await t.type("first\r");
    while (t.ui.mode !== "plan") await t.type(`${ESC}m`);
    await t.type("and this\r");
    const [{ content }] = t.runs[0].sent;
    assert.equal(content[0].text, "and this");
    assert.match(content[1].text, /Plan mode is on/);
  });

  test("enter twice also stops the task for a message that it has not taken yet, with none in the queue", async () => {
    const t = setup();
    await t.type("first\r");
    await t.type("now this\r");
    await t.type("\r");
    assert.deepEqual(t.runs[0].sent, [
      { type: "steer", content: "now this" },
      { type: "interrupt", keep: true },
    ]);
    t.runs[0].end("interrupted");
    await t.screen();
    assert.deepEqual(t.tasks, ["first", "now this"]);
  });

  test("enter twice while a shell command runs: the message is answered, and the command goes on", async (t0) => {
    const exec = (_command, { signal }) =>
      new Promise((end) => signal.addEventListener("abort", () => end({ stdout: "", stderr: "", exitCode: null, killed: "interrupted" })));
    const commands = new BackgroundCommands();
    t0.after(() => commands.close());
    const client = fakeClient((n) =>
      n === 1 ? { content: [toolUse("a", "shell", { command: "npm test" })], stop_reason: "tool_use" } : { content: [text("the title is changed")] },
    );
    const agent = new Agent({
      client,
      executor: { cwd: process.cwd(), platform: "posix", shell: "bash", exec },
      tools: commands.tools,
      background: commands,
    });
    const t = setup({ hostOver: { start: (content) => agent.stream(content) } });
    const until = async (there) => {
      for (let i = 0; i < 200 && !there(); i++) await t.screen();
      assert.ok(there(), String(there));
    };
    await t.type("first\r");
    await until(() => agent.log.some((e) => e.type === "model_response"));
    await t.type("now this\r");
    await t.type("\r");
    await until(() => client.requests.length > 1);
    assert.match(JSON.stringify(client.requests[1].messages.at(-1)), /now this/);
    assert.deepEqual(
      agent.log.filter((e) => e.type === "user").map((e) => [e.content, e.steer]),
      [
        ["first", undefined],
        ["now this", undefined],
      ],
    );
    assert.equal(commands.list()[0].endedAt, undefined);
  });

  test("ctrl+b moves the command that the task waits for; at other times it moves the cursor", async () => {
    let waited = true;
    let moved = 0;
    const t = setup({ hostOver: { waitsForCommand: () => waited, moveCommands: () => waited && (moved++, (waited = false), true) } });
    await t.type("ac\x02b"); // no task runs
    assert.match(await t.screen(), /❯ abc/);
    assert.equal(moved, 0);
    await t.type("\r");
    assert.match(await t.screen(), /ctrl\+b to the background/);
    await t.type("xz\x02");
    assert.equal(moved, 1);
    assert.doesNotMatch(await t.screen(), /to the background/);
    await t.type("\x02y");
    assert.match(await t.screen(), /❯ xyz/, "the first one left the cursor where it was");
    t.runs[0].end();
  });

  test("a message that a hook refuses for the running task no longer waits, and the refusal shows", async () => {
    const t = setup();
    const refused = { type: "hook", event: "UserPromptSubmit", name: "guard", id: "prompt:1", steer: true, block: "looks like a secret" };
    await t.type("first\r");
    await t.type("hunter2\r");
    await t.type("also b\r");
    t.runs[0].push(refused);
    const s = await t.screen();
    assert.match(s, /Hook guard refused the prompt · looks like a secret/);
    assert.doesNotMatch(s, /hunter2/);
    assert.match(s, /next step[^\n]*: also b/);
    t.runs[0].end();
    await t.screen();
    assert.deepEqual(t.tasks, ["first", "also b"]);
  });

  test("enter twice interrupts and sends: what waits goes at once", async () => {
    const t = setup();
    await t.type("first\r");
    await t.type("\r"); // Enter on the empty input with nothing that waits: nothing
    assert.deepEqual(t.runs[0].sent, []);
    await t.type("later\x1b[13;5u");
    await t.type("now this\r");
    await t.type("\r"); // the second Enter
    assert.deepEqual(t.runs[0].sent, [
      { type: "steer", content: "now this" },
      { type: "interrupt", keep: true },
    ]);
    assert.match(await t.screen(), /sending now · stopping the task: later\n.*sending now · stopping the task: now this/);
    t.runs[0].end("interrupted");
    await t.screen();
    assert.deepEqual(t.tasks, ["first", "later\n\nnow this"]);
    assert.doesNotMatch(await t.screen(), /❯ later {3,}queued/, "sent now, not queued");
    await t.type("quick\r");
    t.runs[1].push({ type: "user", content: "quick", steer: true });
    await t.screen();
    await t.type("\r"); // the task has it already
    assert.deepEqual(t.runs[1].sent, [{ type: "steer", content: "quick" }], "nothing waits: the task goes on");
    t.runs[1].end();
    await t.screen();
    await t.type("again\r");
    assert.deepEqual(t.tasks, ["first", "later\n\nnow this", "again"], "idle: Enter just sends");
    assert.doesNotMatch(await t.screen(), /sending now/);
  });

  test("ctrl+o opens the expanded view on the alternate screen; ctrl+o or esc folds it back", async () => {
    const t = setup();
    await t.type("go\r");
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n");
    t.runs[0].push(CALL);
    t.runs[0].push({ type: "tool_result", id: "t1", name: "shell", output: `Exit code: 0\n\nstdout:\n${lines}\n`, isError: false });
    t.runs[0].end();
    let s = await t.screen();
    assert.match(s, /more lines · ctrl\+o/);
    assert.doesNotMatch(s, /line 11/);
    await t.type("\x0f"); // Ctrl+O
    s = await t.screen();
    assert.match(s, /^Expanded view · every tool output and thinking in full/);
    assert.match(s, /line 0[\s\S]*line 11/, "all of the output");
    assert.match(s, /ctrl\+o or esc back/);
    await t.type("x"); // keys go to the view, not the input
    await t.type(ESC);
    await new Promise((r) => setTimeout(r, 60)); // the lone-Esc timeout
    s = await t.screen();
    assert.doesNotMatch(s, /Expanded view/);
    assert.match(s, /❯ go[\s\S]*more lines · ctrl\+o/, "the screen as it was");
    assert.doesNotMatch(s, /❯ x/);
    await t.type("\x0f");
    assert.match(await t.screen(), /Expanded view/);
    await t.type("\x0f");
    assert.doesNotMatch(await t.screen(), /Expanded view/, "ctrl+o folds it back too");
  });

  test("esc pressed while a slow save is written keeps the approved call from starting", async () => {
    let ran = false;
    let turns = 0;
    const message = (content, stop_reason) => ({
      id: "m",
      role: "assistant",
      model: "m1",
      content,
      stop_reason,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    const api = {
      name: "fake",
      sample: async () => (++turns === 1 ? message([{ type: "tool_use", id: "a", name: "change", input: {} }], "tool_use") : message([], "end_turn")),
    };
    const change = { name: "change", description: "", permission: "exec", inputSchema: { type: "object" }, run: async () => ((ran = true), "ok") };
    const cwd = mkdtempSync(join(tmpdir(), "pure-esc-"));
    const session = new AgentSession({
      agent: { cwd, tools: [change] },
      provider: "openai",
      api,
      providerWhy: "test",
      model: "m1",
      effort: "high",
      compat: false,
      env: {},
      store: new SessionStore(mkdtempSync(join(tmpdir(), "pure-esc-")), cwd),
    });
    session.newSession();
    let run;
    const t = setup({ hostOver: { start: (content) => (run = session.stream(content)) } });
    session.inputRead = () => t.ui.inputRead();
    const save = session.store.save.bind(session.store);
    session.store.save = (id, log, ...more) => {
      // What is pressed while the save blocks is read in the round of the event loop after it.
      if (log.at(-1).type === "model_response") setImmediate(() => t.press(ESC));
      return save(id, log, ...more);
    };
    await t.type("go\r");
    assert.equal((await run.result).stopReason, "interrupted");
    assert.equal(ran, false);
  });

  test("esc then enter interrupts and sends; idle ctrl+enter just sends; alt+enter is not a key", async () => {
    const t = setup();
    await t.type("hi\x1b[13;5u");
    assert.deepEqual(t.tasks, ["hi"]);
    await t.type("tab\t");
    assert.deepEqual(t.runs[0].sent, [], "tab does not steer");
    await t.type("\x15later\x1b[13;5u");
    await t.type("now");
    await t.type(ESC); // Esc stops; what is typed stays
    await new Promise((r) => setTimeout(r, 60)); // the lone-Esc timeout
    assert.deepEqual(t.runs[0].sent.at(-1), { type: "interrupt" });
    assert.match(await t.screen(), /❯ now/);
    await t.type("\r"); // Enter before the stop lands: it goes with the rest
    t.runs[0].end("interrupted");
    await t.screen();
    assert.deepEqual(t.tasks, ["hi", "later\n\nnow"]);
    t.runs[1].end();
    await t.screen();
    await t.type("again\x1b[13;3u"); // Alt+Enter (kitty): nothing
    assert.deepEqual(t.tasks, ["hi", "later\n\nnow"]);
    await t.type("\r");
    assert.deepEqual(t.tasks, ["hi", "later\n\nnow", "again"]);
    t.runs[2].end();
    await t.screen();
    assert.match(await t.screen(), /Interrupted · tell pure what to do instead/);
    await t.type("a\x1b[13;2ub"); // Shift+Enter is a newline
    assert.match(await t.screen(), /❯ a\n {2}b/);
  });

  test("slash menu, commands, the ? sheet, and ctrl+c twice to exit", async () => {
    const t = setup();
    await t.type("/st");
    assert.match(await t.screen(), /❯ \/status +model, usage, cache hits and context/);
    await t.type("\r");
    assert.match(await t.screen(), / {2}ran \/status/);
    await t.type("?");
    assert.match(await t.screen(), /shift\+tab +cycle mode/);
    await t.type("\x03");
    assert.match(await t.screen(), /press ctrl\+c again to exit/);
    await t.type("\x03");
    await t.exited;
  });

  test("/view: a picker like effort's, or one setting by name; applied at once, also while busy", async () => {
    const t = setup();
    await t.type("go\r");
    t.runs[0].push({ type: "thinking", delta: "weighing the options" });
    await new Promise((r) => setTimeout(r, 320)); // revealed over ~250 ms
    assert.match(await t.screen(), /∴ Thinking\n {2}weighing the options/);
    await t.type("/view thinking hide\r");
    let s = await t.screen();
    assert.match(s, /thinking: hide/);
    assert.doesNotMatch(s, / {2}weighing the options/);
    await t.type("/view thinking loud\r");
    assert.match(await t.screen(), /\/view takes colours <name>, background dark\|light, thinking full\|brief\|hide/);
    // No argument: the picker, ↑↓ the setting, ←→ its value.
    await t.type("/view\r");
    s = await t.screen();
    assert.match(
      s,
      / {2}View\n {2}❯ Colours +‹ Pure › +1\/\d+ +white and gold\n {4}Background +\[dark\] +light \n {4}Thinking +full +brief +\[hide\]\n {4}Tool output +full +\[brief\]\n/,
    );
    assert.match(s, /↑↓ setting · ←→ change · enter apply · esc cancel/);
    // Colours: a long list, one at a time, shown at once; Esc puts it back.
    await t.type("\x1b[C");
    assert.match(await t.screen(), /❯ Colours +‹ Classic › +2\/\d+ +the palette before schemes/);
    await t.type(ESC);
    await new Promise((r) => setTimeout(r, 60)); // the lone-Esc timeout
    await t.type("/view\r");
    assert.match(await t.screen(), /❯ Colours +‹ Pure ›/, "esc restored it");
    await t.type("\x1b[B\x1b[B\x1b[D\x1b[D"); // thinking: full
    await t.type("\x1b[B\x1b[D"); // tool output: full
    assert.match(await t.screen(), /❯ Tool output +\[full\] +brief +all of it/);
    await t.type("\r");
    assert.match(await t.screen(), /thinking: full · tool output: full/);
    assert.deepEqual(t.saved.at(-1), { thinking: "full", toolOutput: "full" }, "only what was changed");
    // A scheme by name.
    await t.type("/view colours dracula\r");
    assert.match(await t.screen(), /colours: Dracula/);
    assert.deepEqual(t.saved.at(-1), { scheme: "dracula" });
    assert.match(await t.screen(), /∴ Thinking\n {2}weighing the options/);
  });

  test("a coloured line of a command wraps between words and keeps its indent", async () => {
    const line = "\x1b[36mread\x1b[39m \x1b[90mReads a text file with its line numbers, from any line on\x1b[39m";
    const t = setup({
      cols: 40,
      hostOver: {
        command: async (_name, _arg, out) => (out.print(line), out.print("\x1b[90m    a server that says no\tin more than one row\x1b[39m"), true),
      },
    });
    await t.type("/tools\r");
    assert.match(await t.screen(), /\n {2}read Reads a text file with its line\n {2}numbers, from any line on\n/);
    assert.match(await t.screen(), /\n {6}a server that says no +in\n {6}more than one row\n/, "also when the colour starts before the indent");
  });

  test("/view picker saves a background-only change on Enter", async () => {
    const t = setup();
    await t.type("/view\r");
    await t.type("\x1b[B\x1b[C");
    assert.match(await t.screen(), /❯ Background +dark +\[light\]/);
    assert.deepEqual(t.saved, []);
    await t.type("\r");
    assert.deepEqual(t.saved, [{ theme: "light" }]);
    assert.match(await t.screen(), /background: light/);
    await t.type("/view\r");
    await t.type("\r");
    assert.equal(t.saved.length, 1);
  });

  test("/view picker restores the background on Esc", async () => {
    const t = setup();
    await t.type("/view\r");
    await t.type("\x1b[B\x1b[C");
    assert.match(await t.screen(), /❯ Background +dark +\[light\]/);
    await t.type("\x1b[27u"); // Esc in the CSI u protocol.
    await t.type("/view\r");
    assert.match(await t.screen(), /Background +\[dark\] +light/);
    assert.deepEqual(t.saved, []);
  });

  test("/view picker skips saving when Enter confirms unchanged settings", async () => {
    const t = setup();
    await t.type("/view\r");
    await t.type("\r");
    assert.deepEqual(t.saved, []);
  });

  test("/provider: pick a provider or add one, one field at a time; the key is hidden", async () => {
    const t = setup();
    await t.type("/provider\r");
    let s = await t.screen();
    assert.match(s, /Providers/);
    assert.match(s, /Your providers\n.*1\. corp +Anthropic Messages · no key\n.*2\. relay +OpenAI Chat Completions · key set\n/);
    assert.match(s, /3\. openai +OpenAI Responses · \$OPENAI_BASE_URL · key set\n/);
    assert.match(s, /Add your own endpoint, by API format\n.*4\. OpenAI Chat Completions .*\n.*5\. OpenAI Responses .*\n.*6\. Anthropic Messages /);
    await t.type("4");
    assert.match(await t.screen(), /OpenAI Chat Completions: name +step 1 of 5/);
    await t.type("open ai\r"); // a space is not a name
    assert.match(await t.screen(), /letters, digits, - and _/);
    await t.type("\x15local\r"); // ctrl+u clears
    assert.match(await t.screen(), /Base URL +step 2 of 5/);
    await t.type("localhost\r");
    assert.match(await t.screen(), /an http:\/\/ or https:\/\/ URL/);
    await t.type("\x15http://localhost:11434/v1\r");
    assert.match(await t.screen(), /API key +step 3 of 5/);
    await t.type("sk-very-secret");
    s = await t.screen();
    assert.doesNotMatch(s, /very-secret/, "never drawn");
    assert.match(s, /❯ •{14} +14 characters/);
    await t.type("\r");
    // This endpoint lists no models: the id is typed.
    assert.match(await t.screen(), /Default model +step 4 of 5\n {2}this endpoint lists no models\n/);
    await t.type("qwen3\r");
    assert.match(await t.screen(), /This session only/);
    await t.type("2");
    await t.screen();
    assert.deepEqual(t.configured, [
      { name: "local", builtin: false, api: "chat", baseURL: "http://localhost:11434/v1", key: "sk-very-secret", model: "qwen3", save: false },
    ]);
    s = await t.screen();
    assert.match(s, /local set up/);
    assert.doesNotMatch(s, /very-secret/);
    // A built-in one: base URL and key, both may be kept as they are.
    await t.type("/provider\r");
    await t.type("3");
    assert.match(await t.screen(), /openai: base URL +step 1 of 3\n.*\n {2}enter keeps your current endpoint/);
    await t.type("\r\r");
    await t.type("1");
    await t.screen();
    assert.deepEqual({ ...t.configured[1] }, { name: "openai", builtin: true, api: undefined, save: true });
  });

  test("/provider: a URL and key typed for one provider are not kept for another picked after esc", async () => {
    const t = setup();
    const esc = async () => {
      await t.type(ESC);
      await new Promise((r) => setTimeout(r, 60)); // the lone-Esc timeout
    };
    await t.type("/provider\r");
    await t.type("2"); // relay
    await t.type("https://relay.example/v1\r");
    await t.type("sk-relay-only\r");
    assert.match(await t.screen(), /Keep it/);
    await esc();
    assert.match(await t.screen(), /relay: API key[^\n]*\n.*❯ •{13} /, "back at relay's own field, it is there to correct");
    await esc();
    await esc();
    await t.type("3"); // openai: enter keeps its endpoint and key
    assert.doesNotMatch(await t.screen(), /relay\.example/);
    await t.type("\r\r");
    await t.type("1");
    await t.screen();
    assert.deepEqual({ ...t.configured[0] }, { name: "openai", builtin: true, api: undefined, save: true });
  });

  test("/provider: a new endpoint can't take a name in use, in any case", async () => {
    const t = setup();
    await t.type("/provider\r");
    await t.type("4");
    for (const [name, says] of [
      ["relay", /"relay" exists: pick it in the list to change it/],
      ["Corp", /"corp" exists: pick it in the list to change it/],
      ["OpenAI", /taken by a built-in provider/],
    ]) {
      await t.type(`\x15${name}\r`);
      const s = await t.screen();
      assert.match(s, says);
      assert.match(s, /name +step 1 of 5/);
    }
    await t.type("\x15relay-2\r");
    assert.match(await t.screen(), /Base URL +step 2 of 5/);
  });

  test("/provider: after a new URL, the key step says that Enter sends the current key there", async () => {
    const t = setup();
    await t.type("/provider\r");
    await t.type("2"); // relay, whose key is set
    await t.type("\r");
    assert.match(await t.screen(), /enter keeps the current key/);
    await t.type("\x1b[27u");
    await t.type("https://new.example/v1\r");
    assert.match(await t.screen(), /enter sends the current key to the new URL/);
  });

  test("the start card is live until the first output: it follows the window, then goes into the scrollback", async () => {
    const t = setup({ header: (cols) => [`[card ${cols}]`] });
    assert.match(await t.screen(), /^\n\n\[card 100\]\n/);
    await t.resize(80);
    let s = await t.screen();
    assert.match(s, /\[card 80\]/);
    assert.doesNotMatch(s, /\[card 100\]/);
    await t.type("hi\r");
    s = await t.screen();
    assert.match(s, /\[card 80\][\s\S]*❯ hi/, "committed above the first message");
    assert.equal(s.match(/\[card/g).length, 1);
    await t.resize(90);
    assert.doesNotMatch(await t.screen(), /\[card 90\]/, "in the scrollback it stays as it was");
  });

  test("commands that change the agent wait for the task", async () => {
    const t = setup();
    await t.type("work\r");
    await t.type("/model x\r");
    assert.match(await t.screen(), /\/model waits for the task to finish/);
  });

  test("/resume opens the session picker; enter resumes, esc closes", async () => {
    const now = Date.now();
    const t = setup({
      sessions: [
        { id: "aaaa1111", updated: now - 60_000, firstPrompt: "fix the build", turns: 2 },
        { id: "bbbb2222", updated: now - 7200_000, firstPrompt: "write the docs", turns: 5 },
      ],
    });
    await t.type("/resume\r");
    let s = await t.screen();
    assert.match(s, /Resume a session[\s\S]*fix the build \(current\) +1m ago · aaaa1111 · 2 turns[\s\S]*write the docs +2h ago/);
    assert.doesNotMatch(s, /❯ *\n─+\n/, "no input box");
    await t.type("docs");
    await t.type("\r");
    s = await t.screen();
    assert.match(s, / {2}ran \/resume bbbb2222/);
    assert.match(s, /❯ *\n─+\n\? for shortcuts/);
    await t.type("/resume\r");
    await t.type(ESC);
    await new Promise((r) => setTimeout(r, 60)); // the lone-Esc timeout
    assert.match(await t.screen(), /❯ *\n─+\n\? for shortcuts/);
  });

  test("/btw: the answer streams into a panel, mid-task, never into the transcript; esc cancels it", async () => {
    const asked = [];
    const aside = {
      last: undefined,
      ask: (question, { signal, onText }) =>
        new Promise((resolve, reject) => {
          asked.push({ question, signal, onText, resolve: (r) => ((aside.last = { question, answer: r }), resolve(r)) });
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    };
    const t = setup({ aside });
    await t.type("main task\r");
    await t.type("/btw which file was it?\r");
    let s = await t.screen();
    assert.match(s, /btw · which file was it\?/);
    assert.match(s, /answering…/);
    asked[0].onText("It was `config/endpoint.ts`.");
    await t.type("");
    assert.match(await t.screen(), /It was config\/endpoint\.ts\./);
    asked[0].resolve({ text: "It was `config/endpoint.ts`.", tools: ["read"] });
    await t.type("");
    s = await t.screen();
    assert.match(s, /tried to run read · side questions can't run tools/);
    assert.match(s, /esc close/);
    await t.type("\r");
    s = await t.screen();
    assert.doesNotMatch(s, /config\/endpoint/, "closed, and nothing in the transcript");
    assert.deepEqual(t.runs[0].sent, [], "the main task was not interrupted");
    // A bare /btw shows the last answer again; a new one can be cancelled with esc.
    await t.type("/btw\r");
    assert.match(await t.screen(), /btw · which file was it\?[\s\S]*config\/endpoint/);
    await t.type(ESC);
    await new Promise((r) => setTimeout(r, 80)); // a lone esc is told from an escape sequence by a pause
    await t.type("/btw and why?\r");
    await t.type(ESC);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(asked[1].signal.aborted, true);
    assert.doesNotMatch(await t.screen(), /btw · and why/);
    assert.deepEqual(t.runs[0].sent, []);
  });

  test("/model opens the model picker; the choice runs /model and /effort", async () => {
    const active = { model: "corp/test-model", effort: "high" };
    const t = setup({
      rows: 30,
      hostOver: {
        info: () => ({ ...active }),
        command: async (name, arg, out) => {
          active[name] = arg;
          out.print(`ran /${name} ${arg}`);
          return true;
        },
      },
    });
    await t.type("/model\r");
    let s = await t.screen();
    assert.match(
      s,
      /Select model +3 models\n {2}Filter:[\s\S]*corp\n {2}❯ 1\. test-model \(current\) +deepseek +1M ctx +low\/high\/max[\s\S]*OpenAI\n[\s\S]*gpt-6\.2-astra +400k ctx +low–xhigh/,
    );
    assert.match(s, /Effort +low +\[high\] +max/);
    await t.type("astra");
    await t.type(`${ESC}[C`); // → raises the effort to xhigh
    await t.type("\r");
    s = await t.screen();
    assert.match(s, / {2}ran \/model openai\/gpt-6\.2-astra[\s\S]* {2}ran \/effort xhigh/);
    assert.match(s, /❯ *\n─+\n\? for shortcuts/);
    assert.deepEqual(active, { model: "openai/gpt-6.2-astra", effort: "xhigh" });

    await t.type("/model\r");
    await t.type(`${ESC}[D\r`); // same model, lower effort
    assert.deepEqual(active, { model: "openai/gpt-6.2-astra", effort: "high" });
  });

  test("/model applies effort only to the selected provider and id, including aliases and bare ids (#227)", async () => {
    for (const [provider, id, label, matches] of [
      ["anthropic", "opus", `anthropic/${resolveModel("opus")}`, true],
      ["openai-compatible", "vendor/model", "openai-compatible/vendor/model", true],
      ["", "bare", "corp/bare", true],
      ["", "bare", "bare", true],
      ["relay", "test-model", "corp/test-model", false],
    ]) {
      let model = "no model yet";
      const ran = [];
      const t = setup({
        hostOver: {
          info: () => ({ model, effort: "high" }),
          models: async () => [{ provider, id, efforts: ["low"] }],
          command: async (name, arg) => {
            ran.push([name, arg]);
            if (name === "model") model = label;
            return true;
          },
        },
      });
      await t.type("/model\r");
      await t.type("\r");
      const expected = [["model", provider ? `${provider}/${id}` : id]];
      if (matches) expected.push(["effort", "low"]);
      assert.deepEqual(ran, expected, label);
    }
  });

  test("/effort and alt+e open the effort scale", async () => {
    const t = setup();
    await t.type("/effort\r");
    assert.match(await t.screen(), /Effort · corp\/test-model\n +low \[high\] max/);
    await t.type(`${ESC}[D`);
    await t.type("\r");
    assert.match(await t.screen(), / {2}ran \/effort low/);
    await t.type(`${ESC}e`);
    assert.match(await t.screen(), /Effort · corp\/test-model/);
    await t.type("\x03");
    assert.match(await t.screen(), /❯ *\n─+\n\? for shortcuts/);
  });

  test("first run: provider, then a key pasted for this session, then the model picker", async () => {
    const t = setup({ rows: 30, firstRun: { home: "/h/.pure" } });
    let s = await t.screen();
    assert.match(s, /An official API key\n.*6\. OpenAI +OPENAI_API_KEY\n.*7\. Anthropic +ANTHROPIC_API_KEY\n/);
    await t.type("6");
    s = await t.screen();
    assert.match(
      s,
      /How should pure get OPENAI_API_KEY\?[\s\S]*I'll set OPENAI_API_KEY myself +recommended[\s\S]*for this session only +nothing is written to disk[\s\S]*save it +to ~\/\.pure, readable only by you \(0600\)\n {2}↑↓ select · enter choose · esc cancel/,
    );
    await t.type("2");
    await t.type("\x1b[200~sk-test 123\x1b[201~");
    s = await t.screen();
    assert.match(s, /Key: •{10} +10 characters\n {2}it is kept in memory for this session only/);
    assert.doesNotMatch(s, /sk-test/, "the key is never drawn");
    await t.type("\r");
    s = await t.screen();
    assert.deepEqual(t.setups, [{ kind: "key", provider: "openai", key: "sk-test123", save: false }]);
    assert.match(s, /key for openai taken[\s\S]*Select model/);
  });

  test("first run: a provider from the settings is used at once, or asked for its key", async () => {
    const t = setup({ rows: 30, firstRun: { home: "/h/.pure" } });
    assert.match(
      await t.screen(),
      /Welcome to pure +choose how to reach a model\n {2}Your providers\n {2}❯ 1\. corp +Anthropic Messages · no key\n {4}2\. relay +OpenAI Chat Completions · key set\n/,
    );
    await t.type("1");
    assert.match(await t.screen(), /corp: base URL +step 1 of 3/);
    await t.type("\x1b[27u"); // Esc goes back to the setup
    assert.match(await t.screen(), /Welcome to pure/);
    await t.type("2");
    assert.match(await t.screen(), /using relay/);
    assert.deepEqual(t.configured, ["relay"]);
  });

  test("first run: an official API that has its credentials can be chosen as it is", async () => {
    const t = setup({ rows: 30, firstRun: { home: "/h/.pure", official: { anthropic: true } } });
    assert.match(await t.screen(), /2\. relay .*\n {4}3\. openai +OpenAI Responses .*key set\n {4}4\. anthropic +Anthropic Messages · key set\n/);
    await t.type("4");
    assert.deepEqual(t.configured, ["anthropic"]);
  });

  test("first run: why the chosen provider can't be used is said whole, also in a narrow window", async () => {
    const problem = 'the saved provider "corp" can\'t be used: CORP_API_KEY is not set';
    const t = setup({ rows: 40, cols: 44, firstRun: { home: "/h/.pure", problem } });
    assert.ok((await t.screen()).replace(/\s+/g, " ").includes(problem));
  });

  test("adding an endpoint: when its models can't be listed, it says why and takes a typed id", async () => {
    const t = setup({ rows: 30, listed: { models: [], problem: "the endpoint refused the key (401); esc goes back to it" } });
    await t.type("/provider\r");
    await t.type("4");
    await t.type("mine\rhttps://relay.example.com/v1\rsk-1\r");
    assert.match(await t.screen(), /Default model +step 4 of 5\n {2}the endpoint refused the key \(401\); esc goes back to it\n {2}❯/);
    await t.type("\r");
    assert.match(await t.screen(), /this one is needed/);
    await t.type("\x1b[27u\x1b[27u");
    assert.match(await t.screen(), /Base URL +step 2 of 5\n {2}❯ https:\/\/relay\.example\.com\/v1\n/);
  });

  test("first run: an endpoint can be added on the spot, by API format", async () => {
    const listed = { models: ["m0", "m1"].map((id) => ({ id, provider: "mine" })) };
    const t = setup({ rows: 30, listed, firstRun: { home: "/h/.pure" } });
    assert.match(
      await t.screen(),
      /Add your own endpoint, by API format\n.*3\. OpenAI Chat Completions .*\n.*4\. OpenAI Responses .*\n.*5\. Anthropic Messages /,
    );
    await t.type("5");
    assert.match(await t.screen(), /Anthropic Messages: name +step 1 of 5/);
    await t.type("mine\rhttps://relay.example.com\rsk-1\r");
    // The default model is picked from what the endpoint lists.
    assert.match(await t.screen(), /Default model +2 models · step 4 of 5\n[\s\S]*❯ 1\. m0[\s\S]*2\. m1/);
    assert.deepEqual(t.asked, [{ name: "mine", api: "anthropic", baseURL: "https://relay.example.com", key: "sk-1" }]);
    // Back to the key, which is kept, and on again.
    await t.type("\x1b[27u");
    assert.match(await t.screen(), /API key +step 3 of 5\n {2}❯ •{4} +4 characters/);
    await t.type("\r");
    await t.type("\x1b[B\r");
    await t.type("1");
    assert.match(await t.screen(), /mine set up/);
    assert.deepEqual(t.configured, [
      { name: "mine", builtin: false, api: "anthropic", baseURL: "https://relay.example.com", key: "sk-1", model: "m1", save: true },
    ]);
  });

  test("first run: setting the variable yourself prints how, then quits", async () => {
    const t = setup({ rows: 30, firstRun: { home: "/h/.pure" } });
    await t.type("6");
    await t.type("1");
    await t.exited;
    assert.match(await t.screen(), /OPENAI_API_KEY[\s\S]*Then run pure again\./);
    assert.deepEqual(t.setups, []);
  });

  test("model picker targets the chosen provider when it has no default model, on first run and mid-session (#227)", async () => {
    const ran = [];
    const first = setup({
      rows: 30,
      firstRun: { home: "/h/.pure" },
      hostOver: {
        info: () => ({ model: "no model yet" }),
        models: async () => [],
        useProvider: async (name) => ({ lines: [`${name}: now pick its model`], pick: true }),
        command: async (name, arg, out) => (ran.push([name, arg]), out.print(`ran /${name} ${arg}`), true),
      },
    });
    await first.type("2"); // relay (keySet: true) -> pick: true
    await first.screen();
    await first.type("qwen3\r");
    await first.screen();
    assert.deepEqual(ran, [["model", "relay/qwen3"]]);

    ran.length = 0;
    const mid = setup({
      rows: 30,
      hostOver: {
        info: () => ({ model: "corp/test-model", effort: "high" }),
        models: async () => [{ id: "test-model", provider: "corp", efforts: ["low"] }, ...MODELS.slice(1)],
        configureProvider: async (r) => ({ lines: [`${r.name}: now pick its model`], pick: true }),
        command: async (name, arg, out) => (ran.push([name, arg]), out.print(`ran /${name} ${arg}`), true),
      },
    });
    await mid.type("/provider\r");
    await mid.type("2"); // relay
    await mid.type("\r\r");
    await mid.type("1"); // save -> pick: true
    await mid.screen();
    await mid.type("bad id\x1b[D\r");
    assert.deepEqual(ran, [], "an invalid id must not switch the model or change the previous provider's effort");
    await mid.type("\x15\x1b[C");
    // Even when another provider lists the exact same id (and restricts effort to low), free-text binds to relay without clamping effort.
    await mid.type("test-model\r");
    await mid.screen();
    assert.deepEqual(ran, [["model", "relay/test-model"]]);
  });

  test("the picker after /provider asks for the chosen provider's own list (#227)", async () => {
    const asked = [];
    const t = setup({
      rows: 30,
      hostOver: {
        models: async (only) => (asked.push(only), only === "relay" ? [{ id: "qwen", provider: "relay" }] : MODELS),
        configureProvider: async (r) => ({ lines: [`${r.name}: now pick its model`], pick: true }),
      },
    });
    await t.type("/provider\r");
    await t.type("2"); // relay
    await t.type("\r\r");
    await t.type("1"); // save -> pick: true
    const s = await t.screen();
    assert.match(s, /qwen/);
    assert.doesNotMatch(s, /no list from relay/);
    assert.equal(asked.at(-1), "relay");
  });

  test("/provider: switching providers uses the requested effort and the new model limits (#227)", async (t) => {
    const corp = await stubServer(() => ({ body: { data: [{ id: "test-model", effort: { supported_levels: ["low"] } }] } }));
    t.after(() => corp.close());
    let listed = [];
    const relay = await stubServer(() => ({ body: { data: listed } }));
    t.after(() => relay.close());
    const providers = { corp: { api: "chat", baseURL: corp.url }, relay: { api: "chat", baseURL: relay.url } };
    const home = mkdtempSync(join(tmpdir(), "pure-picker-"));
    const previous = process.env.PURE_HOME;
    process.env.PURE_HOME = home;
    t.after(() => {
      if (previous === undefined) delete process.env.PURE_HOME;
      else process.env.PURE_HOME = previous;
      rmSync(home, { recursive: true });
    });
    for (const [effort, levels, keys, expected] of [
      ["high", null, "", "high"],
      ["medium", null, "\x1b[C", "high"],
      ["high", ["medium", "max"], "\x1b[C", "max"],
    ]) {
      listed = levels ? [{ id: "test-model", effort: { supported_levels: levels } }] : [];
      const session = new AgentSession({
        agent: { cwd: home, tools: [] },
        provider: "corp",
        api: createProvider("corp", {}, providers),
        providerWhy: "test",
        providers,
        model: "test-model",
        effort,
        compat: false,
        env: {},
        store: new SessionStore(home, home),
      });
      saveUserConfig(home, { effort });
      await session.models();
      assert.equal(interactiveInfo(session).effort, "low");
      const ran = [];
      const ui = setup({
        rows: 30,
        hostOver: {
          info: () => interactiveInfo(session),
          models: () => session.models(),
          configureProvider: async (r) => useProvider(session, r.name),
          command: (name, arg, out) => {
            ran.push([name, arg]);
            return runCommand({ session }, out, name, arg);
          },
        },
      });
      await ui.type("/provider\r");
      await ui.type("2\r\r1");
      await ui.screen();
      await ui.type("test-model" + keys + "\r");
      await ui.screen();
      assert.deepEqual(ran, [["model", "relay/test-model"], ...(keys ? [["effort", expected]] : [])]);
      assert.equal(session.label, "relay/test-model");
      assert.deepEqual(readConfig(userConfigFile(home)), { provider: "relay", model: "test-model", effort: expected });
    }
    assert.equal(corp.requests[0].url, "/v1/models");
    assert.equal(relay.requests[0].url, "/v1/models");
  });

  test("/provider: Esc from Keep it restores a free-text ID alongside listed models (#227)", async () => {
    const t = setup({ rows: 30, listed: { models: [{ id: "m0", provider: "mine" }] } });
    await t.type("/provider\r");
    await t.type("4mine\rhttps://relay.example.com/v1\r\r");
    await t.screen();
    await t.type("vendor/custom:1.2\r");
    assert.match(await t.screen(), /Keep it/);
    await t.type("\x1b[27u");
    assert.match(await t.screen(), /Filter: vendor\/custom:1\.2/);
    await t.type("\r1");
    await t.screen();
    assert.equal(t.configured[0]?.model, "vendor/custom:1.2");
    assert.equal(t.asked.length, 1);
  });

  test("/provider: a rejected listed model cannot change the previous model's effort (#227)", async (ctx) => {
    const home = mkdtempSync(join(tmpdir(), "pure-picker-"));
    const previous = process.env.PURE_HOME;
    process.env.PURE_HOME = home;
    ctx.after(() => {
      if (previous === undefined) delete process.env.PURE_HOME;
      else process.env.PURE_HOME = previous;
      rmSync(home, { recursive: true });
    });
    const session = new AgentSession({
      agent: { cwd: home, tools: [] },
      api: { name: "corp" },
      provider: "corp",
      providers: { corp: { api: "chat" }, relay: { api: "chat", keyEnv: "RELAY_KEY" } },
      env: {},
      model: "test-model",
      effort: "high",
    });
    const ran = [];
    const t = setup({
      hostOver: {
        info: () => ({ model: session.label, effort: session.effort }),
        configureProvider: async ({ name }) => ({ lines: [`${name}: now pick its model`], pick: true }),
        models: async () => [
          { id: "bad id", provider: "relay", efforts: ["low"] },
          { id: "test-model", provider: "relay", efforts: ["low"] },
          MODELS[0],
        ],
        command: (name, arg, out) => {
          ran.push([name, arg]);
          return runCommand({ session }, out, name, arg);
        },
      },
    });
    await t.type("/provider\r");
    await t.type("2\r\r2"); // relay, keep the endpoint and key, this session only
    assert.match(await t.screen(), /Select model[\s\S]*❯ 1\. bad id/);
    await t.type("\r");
    assert.match(await t.screen(), /a model id has no spaces/);
    assert.equal(session.label, "corp/test-model");
    assert.equal(session.effort, "high");
    assert.deepEqual(ran, [["model", "relay/bad id"]]);

    await t.type("/model\r");
    await t.type("relay\x1b[B\r"); // same id, different provider, missing key
    assert.match(await t.screen(), /the relay provider can't be used: RELAY_KEY is not set/);
    assert.equal(session.label, "corp/test-model");
    assert.equal(session.effort, "high");
    assert.deepEqual(ran.at(-1), ["model", "relay/test-model"]);

    // The active label alone cannot distinguish a failed re-selection from a successful one.
    ctx.mock.method(session, "switchModel", () => {
      throw new Error("cannot reconfigure this session");
    });
    await t.type("/model\r");
    await t.type(`${ESC}[D\r`); // same model, lower effort
    assert.match(await t.screen(), /cannot reconfigure this session/);
    assert.equal(session.effort, "high");
    assert.deepEqual(ran.at(-1), ["model", "corp/test-model"]);
  });

  test("/provider: reject invalid listed ids before Keep it and preserve saved providers (#227)", async (ctx) => {
    const home = mkdtempSync(join(tmpdir(), "pure-picker-"));
    ctx.after(() => rmSync(home, { recursive: true }));
    const file = userConfigFile(home);
    const corp = { api: "anthropic", baseURL: "https://corp.example.com", model: "test-model" };
    saveUserConfig(home, { providers: { corp } });
    const original = readFileSync(file, "utf8");
    const t = setup({
      listed: { models: ["bad id", "", "valid-id"].map((id) => ({ id, provider: "mine" })) },
      hostOver: {
        configureProvider: async ({ name, api, baseURL, model, save }) => {
          if (save) saveUserConfig(home, { providers: { ...readConfig(file).providers, [name]: { api, baseURL, model } } });
          return { lines: [], pick: false };
        },
      },
    });
    await t.type("/provider\r");
    await t.type("4mine\rhttps://relay.example.com/v1\r\r");
    assert.match(await t.screen(), /Default model[\s\S]*❯ 1\. bad id/);
    await t.type("\r");
    const rejected = await t.screen();
    assert.doesNotMatch(rejected, /Keep it/);
    assert.match(rejected, /Default model[\s\S]*a model id has no spaces/);
    await t.type("\r"); // A second Enter would save the invalid default if the form had advanced.
    assert.equal(readFileSync(file, "utf8"), original);
    await t.type("\x1b[B\r");
    assert.match(await t.screen(), /Default model[\s\S]*a model id is required/);
    await t.type("\x1b[B");
    assert.doesNotMatch(await t.screen(), /a model id is required/);
    await t.type("\r");
    assert.match(await t.screen(), /Keep it/);
    await t.type("1");
    assert.deepEqual(readConfig(file).providers, { corp, mine: { api: "chat", baseURL: "https://relay.example.com/v1", model: "valid-id" } });
  });

  test("/provider: model list picker rejects spaces in free-text ids, esc keeps typed id, ctrl+c aborts fetch (#227)", async () => {
    const listed = { models: [{ id: "m0", provider: "mine" }] };
    const t = setup({ rows: 30, listed });
    await t.type("/provider\r");
    await t.type("4");
    await t.type("mine\rhttps://relay.example.com/v1\rsk-1\r");
    await t.screen();
    await t.type("my model\r");
    assert.match(await t.screen(), /nothing matches/, "a query with spaces is not offered as a model id");
    await t.type("\x15custom-id\r");
    await t.type("1");
    await t.screen();
    assert.equal(t.configured[0]?.model, "custom-id");

    // Fallback typed model: Esc from "Keep it" restores the typed model id.
    const t2 = setup({ rows: 30, listed: { models: [] } });
    await t2.type("/provider\r");
    await t2.type("4");
    await t2.type("local\rhttp://localhost:11434/v1\r\r");
    await t2.screen();
    await t2.type("qwen3\r");
    assert.match(await t2.screen(), /Keep it/);
    await t2.type("\x1b[27u");
    assert.match(await t2.screen(), /Default model[\s\S]*❯ qwen3/);

    // Ctrl+C while loading models aborts the in-flight request.
    let signal;
    const t3 = setup({
      rows: 30,
      hostOver: {
        endpointModels: (_r, s) => ((signal = s), new Promise(() => {})),
      },
    });
    await t3.type("/provider\r");
    await t3.type("4");
    await t3.type("slow\rhttps://slow.example/v1\r\r");
    await t3.screen();
    assert.equal(signal.aborted, false);
    await t3.type("\x03");
    assert.equal(signal.aborted, true);
  });

  test("session-only first-run setup and /provider pass follow-up model and effort picks to setSessionModel (#228)", async () => {
    const ran = [];
    const sessionOnly = [];
    const t1 = setup({
      rows: 30,
      firstRun: { home: "/h/.pure" },
      hostOver: {
        command: async (name, arg) => (ran.push([name, arg]), true),
        setSessionModel: async (spec, effort) => (sessionOnly.push([spec, effort]), [`using ${spec} for this session only`]),
      },
    });
    await t1.type("6"); // OpenAI
    await t1.type("2"); // this session only
    await t1.type("sk-test123\r");
    await t1.screen();
    await t1.type("astra");
    await t1.type(`${ESC}[C\r`); // raise effort to xhigh and pick
    await t1.screen();
    assert.deepEqual(ran, []);
    assert.deepEqual(sessionOnly, [["openai/gpt-6.2-astra", "xhigh"]]);

    sessionOnly.length = 0;
    const t2 = setup({
      rows: 30,
      hostOver: {
        info: () => ({ model: "no model yet" }),
        models: async () => [{ id: "relay-astra", provider: "relay", efforts: ["low", "medium", "high", "xhigh"] }, ...MODELS],
        command: async (name, arg) => (ran.push([name, arg]), true),
        configureProvider: async (r) => ({ lines: [`${r.name}: now pick its model`], pick: true }),
        setSessionModel: async (spec, effort) => (sessionOnly.push([spec, effort]), [`using ${spec} for this session only`]),
      },
    });
    await t2.type("/provider\r");
    await t2.type("2"); // relay
    await t2.type("\r\r");
    await t2.type("2"); // This session only -> pick: true
    await t2.screen();
    await t2.type("astra");
    await t2.type(`${ESC}[C\r`);
    await t2.screen();
    assert.deepEqual(ran, []);
    assert.deepEqual(sessionOnly, [["relay/relay-astra", "xhigh"]]);
  });

  test("session-only /provider with no default model binds provider, preserves preferred effort, guards rejections, and keeps config off disk (#227, #228)", async (t) => {
    const corp = await stubServer(() => ({ body: { data: [{ id: "test-model", effort: { supported_levels: ["low"] } }] } }));
    t.after(() => corp.close());
    const relay = await stubServer(() => ({ body: { data: [] } }));
    t.after(() => relay.close());
    const home = mkdtempSync(join(tmpdir(), "pure-picker-"));
    const previous = process.env.PURE_HOME;
    process.env.PURE_HOME = home;
    t.after(() => {
      if (previous === undefined) delete process.env.PURE_HOME;
      else process.env.PURE_HOME = previous;
      rmSync(home, { recursive: true });
    });
    const providers = { corp: { api: "chat", baseURL: corp.url }, relay: { api: "chat", baseURL: relay.url } };
    saveUserConfig(home, { provider: "corp", model: "test-model", effort: "high", providers });
    const originalConfig = readFileSync(userConfigFile(home), "utf8");
    const env = {};
    const typed = new Set();
    const session = new AgentSession({
      agent: { cwd: home, tools: [] },
      provider: "corp",
      api: createProvider("corp", env, providers),
      providerWhy: "test",
      providers,
      model: "test-model",
      effort: "high",
      compat: false,
      env,
      store: new SessionStore(home, home),
    });
    await session.models();
    assert.equal(interactiveInfo(session).effort, "low");
    assert.equal(interactiveInfo(session).preferredEffort, "high");

    let extraRelay = [{ id: "bad id", provider: "relay", efforts: ["low"] }];
    const ui = setup({
      rows: 30,
      hostOver: {
        info: () => interactiveInfo(session),
        models: async () => [...extraRelay, ...(await session.models())],
        configureProvider: async (r) =>
          applyProviderSetup(r, {
            home,
            shell: { ...env },
            env,
            providers: session.providers,
            typed,
            useProvider: (name, save) => useProvider(session, name, save),
            forgetModels: (name, save) => session.forgetModels(name, save),
          }),
        setSessionModel: async (spec, level) => applySessionModel({ session }, spec, level),
        command: (name, arg, out) => runCommand({ session }, out, name, arg),
      },
    });

    // 1. Listed invalid id in session-only follow-up picker is rejected without changing model, effort, or disk.
    await ui.type("/provider\r");
    await ui.type("2\r\r2"); // relay, keep endpoint/key, This session only
    assert.match(await ui.screen(), /Select model[\s\S]*❯ 1\. bad id/);
    await ui.type("\r");
    assert.match(await ui.screen(), /a model id has no spaces/);
    assert.equal(session.label, "corp/test-model");
    assert.equal(session.effort, "high");
    assert.equal(readFileSync(userConfigFile(home), "utf8"), originalConfig);

    // 2. Empty relay list: typing same-named "test-model" binds to relay (not corp), keeps preferredEffort "high", writes nothing to disk.
    extraRelay = [];
    await ui.type("/provider\r");
    await ui.type("2\r\r2"); // relay, This session only
    assert.match(await ui.screen(), /no list from relay: type an id/);
    await ui.type("test-model\r");
    await ui.screen();
    assert.equal(session.label, "relay/test-model");
    assert.equal(session.effort, "high");
    assert.equal(readFileSync(userConfigFile(home), "utf8"), originalConfig);
    assert.equal(existsSync(credentialsFile(home)), false);

    // 3. Subsequent /model and /effort while session-only provider is active also stay off disk.
    await ui.type("/model relay/other-model\r");
    await ui.type("/effort medium\r");
    await ui.screen();
    assert.equal(session.label, "relay/other-model");
    assert.equal(session.effort, "medium");
    assert.equal(readFileSync(userConfigFile(home), "utf8"), originalConfig);
  });

  test("session-only /provider preserves preferredEffort when target model clamps it, while explicit changes update in memory (#227, #228)", async (t) => {
    const corp = await stubServer(() => ({ body: { data: [{ id: "test-model", effort: { supported_levels: ["low"] } }] } }));
    t.after(() => corp.close());
    const relay = await stubServer(() => ({ body: { data: [{ id: "limited", effort: { supported_levels: ["medium", "max"] } }] } }));
    t.after(() => relay.close());
    const home = mkdtempSync(join(tmpdir(), "pure-picker-"));
    const previous = process.env.PURE_HOME;
    process.env.PURE_HOME = home;
    t.after(() => {
      if (previous === undefined) delete process.env.PURE_HOME;
      else process.env.PURE_HOME = previous;
      rmSync(home, { recursive: true });
    });
    const providers = { corp: { api: "chat", baseURL: corp.url }, relay: { api: "chat", baseURL: relay.url } };
    saveUserConfig(home, { provider: "corp", model: "test-model", effort: "high", providers });
    const originalConfig = readFileSync(userConfigFile(home), "utf8");
    const env = {};
    const typed = new Set();
    const session = new AgentSession({
      agent: { cwd: home, tools: [] },
      provider: "corp",
      api: createProvider("corp", env, providers),
      providerWhy: "test",
      providers,
      model: "test-model",
      effort: "high",
      compat: false,
      env,
      store: new SessionStore(home, home),
    });
    await session.models();
    const ui = setup({
      rows: 30,
      hostOver: {
        info: () => interactiveInfo(session),
        models: () => session.models(),
        configureProvider: async (r) =>
          applyProviderSetup(r, {
            home,
            shell: { ...env },
            env,
            providers: session.providers,
            typed,
            useProvider: (name, save) => useProvider(session, name, save),
            forgetModels: (name, save) => session.forgetModels(name, save),
          }),
        setSessionModel: async (spec, level) => applySessionModel({ session }, spec, level),
        command: (name, arg, out) => runCommand({ session }, out, name, arg),
      },
    });

    // Accepting without moving effort preserves preferredEffort ("high") while displaying fitted "medium" and writing nothing to disk.
    await ui.type("/provider\r");
    await ui.type("2\r\r2"); // relay, keep endpoint/key, This session only
    assert.match(await ui.screen(), /Select model[\s\S]*❯ 1\. limited/);
    await ui.type("\r");
    assert.match(await ui.screen(), /using relay\/limited \(medium\) for this session only/);
    assert.equal(session.label, "relay/limited");
    assert.equal(session.effort, "high");
    assert.equal(interactiveInfo(session).effort, "medium");
    assert.equal(interactiveInfo(session).preferredEffort, "high");
    assert.equal(readFileSync(userConfigFile(home), "utf8"), originalConfig);
    assert.equal(existsSync(credentialsFile(home)), false);

    // Explicitly moving effort to "max" updates session.effort in memory without writing to disk.
    await ui.type("/provider\r");
    await ui.type("2\r\r2");
    await ui.screen();
    await ui.type(`${ESC}[C\r`);
    assert.match(await ui.screen(), /using relay\/limited \(max\) for this session only/);
    assert.equal(session.label, "relay/limited");
    assert.equal(session.effort, "max");
    assert.equal(readFileSync(userConfigFile(home), "utf8"), originalConfig);
    assert.equal(existsSync(credentialsFile(home)), false);
  });

  test("a resumed conversation is drawn above a rule", async () => {
    const t = setup({
      replay: [
        { type: "user", content: "fix the build" },
        { type: "text", delta: "Looking." },
        CALL,
        { type: "model_response", message: { content: [], usage: { input_tokens: 2000, output_tokens: 10 } } },
        { type: "tool_result", id: "t1", name: "shell", output: "Exit code: 0\n\nstdout:\n a.ts | 2 +-", isError: false },
      ],
    });
    const s = await t.screen();
    assert.match(s, /❯ fix the build *\n *\n\n● Looking\.\n\n● Run git diff --stat[\s\S]*── resumed ─+\n[\s\S]*ctx 2%/);
  });
});

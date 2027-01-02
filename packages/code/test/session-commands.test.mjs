// Background commands in Pure Code: over --rpc with the whole program, in a session that changes its conversation, the
// terminal's words for them, and the folder of their output.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, mock, test } from "node:test";
import { Agent, BackgroundCommands, shell } from "@pure-agent/core";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";
import { shells } from "../dist/commands/shells.js";
import { besideNow, commandEnded, commandTable, moveWaited, servicesRunning } from "../dist/modes/beside.js";
import { AgentSession } from "../dist/session/agent-session.js";
import { commandOutput, outputFolder, pruneCommandOutput } from "../dist/session/command-output.js";
import { sessionCommands, withCommands } from "../dist/session/session-commands.js";
import { SessionStore } from "../dist/session/store.js";
import { api, client, jsonRun, tmp } from "./cli-harness.mjs";

/** Goes on until the file `name` is in the folder. */
// It ends by itself after the time that a test file has, so that a test that fails or is cut off leaves nothing behind.
const until = (name) =>
  `node -e "console.log('up'); setTimeout(() => process.exit(4), 60_000); setInterval(() => require('fs').existsSync('${name}') && process.exit(3), 20)"`;
const allow = ["--allow", "exec"];
const names = (body) => body.tools.map((t) => t.name);

describe("--rpc", () => {
  test("a command goes on while the task does, is listed, and the model is told of its end", async () => {
    const cwd = tmp();
    const bodies = [];
    api.reply = (b) => {
      bodies.push(b);
      if (b.messages.length > 1) return { text: `answer ${bodies.length}` };
      return { tool: { id: "t1", name: "shell", input: { command: until("go.txt"), description: "Run the tests", background: true } } };
    };
    const c = await client(["-C", cwd, "--save", ...allow]);
    assert.ok(["shell", "shell_output", "shell_stop"].every((name) => c.ready.tools.includes(name)));
    assert.deepEqual(await c.ask({ type: "background_commands" }), { type: "background_commands", commands: [], req: 1 });
    c.send({ type: "prompt", content: "test it" });
    const began = await c.until((l) => l.type === "background_command");
    assert.deepEqual([began.description, began.service, began.endedAt], ["Run the tests", false, undefined]);
    await c.until((l) => l.event?.type === "text" || l.event?.type === "text_delta" || l.event?.type === "model_response");
    const { commands } = await c.ask({ type: "background_commands" });
    assert.deepEqual(
      commands.map((x) => x.id),
      [began.id],
    );
    const { session } = await c.ask({ type: "state" });
    assert.equal(path.basename(path.dirname(began.file)), session);
    fs.writeFileSync(path.join(cwd, "go.txt"), "");
    const ended = await c.until((l) => l.type === "background_command");
    assert.deepEqual([ended.id, ended.exitCode], [began.id, 3]);
    assert.equal((await c.event("done")).result, "answer 3");
    assert.match(JSON.stringify(bodies[2].messages.at(-1)), /The background command sh-\w{4} ended with exit code 3/);
    assert.equal(fs.readFileSync(began.file, "utf8"), "up\n");
    await c.close();
  });

  test("a message while a command runs: the quick answer knows how far it is, and the task reads the message while it goes on", async () => {
    const cwd = tmp();
    const bodies = [];
    const aside = (b) => JSON.stringify(b.messages.at(-1)).includes("Give a quick first reply");
    api.reply = (b) => {
      bodies.push(b);
      if (aside(b)) return { text: "The tests run." };
      return b.messages.length > 1
        ? { text: "ok" }
        : { tool: { id: "t1", name: "shell", input: { command: until("go.txt"), description: "Run the tests" } } };
    };
    const c = await client(["-C", cwd, ...allow]);
    c.send({ type: "prompt", content: "test it" });
    await c.event("tool_output");
    assert.equal((await c.ask({ type: "aside", content: "how far is it?", steer: true })).text, "The tests run.");
    assert.match(
      JSON.stringify(bodies.find(aside).messages.at(-1)),
      /Commands that run now:.*Run the tests \(a call waits for it\).*up.*how far is it/,
    );
    const { output } = await c.event("tool_result");
    assert.match(output, /^The user has written to you, so it goes on in the background as sh-\w{4}/);
    assert.equal((await c.event("user")).steer, true);
    fs.writeFileSync(path.join(cwd, "go.txt"), "");
    assert.equal((await c.until((l) => l.type === "background_command" && l.endedAt)).exitCode, 3);
    await c.event("done");
    await c.close();
  });

  test("while the task only waits for a command, a message goes to it with no answer beside it", async () => {
    const cwd = tmp();
    const asked = [];
    api.reply = (b) => {
      asked.push(JSON.stringify(b.messages.at(-1)));
      return asked.length === 1
        ? { tool: { id: "t1", name: "shell", input: { command: until("go.txt"), background: true } } }
        : { text: `turn ${asked.length}` };
    };
    const c = await client(["-C", cwd, ...allow]);
    c.send({ type: "prompt", content: "test it" });
    await c.event("waiting");
    const reply = await c.ask({ type: "aside", content: "and the title?", steer: true });
    assert.deepEqual([reply.type, reply.text, reply.tools, reply.steered], ["aside", "", [], true]);
    await c.event("waiting");
    assert.equal(asked.length, 3, "one answer");
    assert.match(asked[2], /and the title\?/);
    assert.doesNotMatch(asked[2], /already replied/);
    fs.writeFileSync(path.join(cwd, "go.txt"), "");
    assert.equal((await c.event("done")).stopReason, "end_turn");
    await c.close();
  });

  test("the user has the command that the task waits for go on in the background", async () => {
    const cwd = tmp();
    const bodies = [];
    api.reply = (b) => {
      bodies.push(b);
      return b.messages.length > 1 ? { text: "on" } : { tool: { id: "t1", name: "shell", input: { command: until("go.txt") } } };
    };
    const c = await client(["-C", cwd, ...allow]);
    assert.equal((await c.ask({ type: "move_to_background" })).moved, 0);
    c.send({ type: "prompt", content: "test it" });
    await c.event("tool_output");
    const reply = await c.ask({ type: "move_to_background" });
    assert.deepEqual([reply.type, reply.moved], ["moved_to_background", 1]);
    await c.event("waiting");
    assert.match(JSON.stringify(bodies[1].messages.at(-1)), /The user moved it to the background after/);
    fs.writeFileSync(path.join(cwd, "go.txt"), "");
    assert.equal((await c.event("done")).stopReason, "end_turn");
    await c.close();
  });

  test("an interrupt with `keep`: the command that the task is at goes on, and the next task is told how it ended", async () => {
    const cwd = tmp();
    let asked = 0;
    api.reply = () => (asked++ ? { text: "ok" } : { tool: { id: "t1", name: "shell", input: { command: until("go.txt") } } });
    const c = await client(["-C", cwd, ...allow]);
    c.send({ type: "prompt", content: "test it" });
    await c.event("tool_output");
    c.send({ type: "interrupt", keep: true });
    assert.equal((await c.event("done")).stopReason, "interrupted");
    c.send({ type: "prompt", content: "change the title" });
    fs.writeFileSync(path.join(cwd, "go.txt"), "");
    assert.equal((await c.until((l) => l.type === "background_command" && l.endedAt)).exitCode, 3);
    assert.match((await c.event("notice")).content, /ended with exit code 3/);
    await c.event("done");
    await c.close();
  });

  test("a service outlasts its task; the client stops it, and only what is there", async () => {
    api.reply = (b) =>
      b.messages.length > 1 ? { text: "it runs" } : { tool: { id: "t1", name: "shell", input: { command: until("never"), service: true } } };
    const c = await client(["-C", tmp(), ...allow]);
    await c.run("serve it");
    const [{ id, endedAt }] = (await c.ask({ type: "background_commands" })).commands;
    assert.equal(endedAt, undefined);
    assert.equal((await c.ask({ type: "stop_background_command", id: "sh-none" })).message, "there is no background command sh-none");
    assert.match((await c.ask({ type: "stop_background_command" })).message, /needs a non-empty string "id"/);
    const stopped = await c.ask({ type: "stop_background_command", id });
    assert.deepEqual([stopped.type, stopped.id, stopped.stoppedBy, stopped.exitCode], ["background_command", id, "user", null]);
    await c.close();
  });

  test("the end of pure ends them, and a conversation that is opened again is told so", async () => {
    const env = { PURE_HOME: tmp() };
    const cwd = tmp();
    const bodies = [];
    api.reply = (b) => {
      bodies.push(b);
      return b.messages.length > 1
        ? { text: "it runs" }
        : { tool: { id: "t1", name: "shell", input: { command: until("never"), description: "Start the server", service: true } } };
    };
    const kept = path.join(env.PURE_HOME, "command-output");
    const unsaved = await client(["-C", cwd, ...allow], env);
    await unsaved.run("serve it");
    assert.match(fs.readdirSync(kept).join(), /^unsaved-\w+$/);
    await unsaved.close();
    assert.deepEqual(fs.readdirSync(kept), []);

    const named = await client(["-C", cwd, "--session", path.join(cwd, "mine.jsonl"), ...allow], { PURE_HOME: tmp() });
    await named.run("serve it");
    const [{ file: output }] = (await named.ask({ type: "background_commands" })).commands;
    await named.close();
    assert.match(fs.readFileSync(output, "utf8"), /^up/, "what it printed stays with a conversation that is kept in a file");

    const c = await client(["-C", cwd, "--save", ...allow], env);
    await c.run("serve it");
    const { session } = await c.ask({ type: "state" });
    const [{ file }] = (await c.ask({ type: "background_commands" })).commands;
    await c.close();
    fs.rmSync(file); // on Windows not while a process has it open

    const again = await client(["-C", cwd, "--save", ...allow], env);
    await again.ask({ type: "open", id: session });
    assert.deepEqual((await again.ask({ type: "background_commands" })).commands, []);
    await again.run("is it up?");
    await again.run("sure?");
    await again.close();
    const told = JSON.stringify(bodies.at(-1).messages).match(/sh-\w{4} was stopped when the conversation was closed\.\\nPurpose: Start the server/g);
    assert.equal(told.length, 1);
    assert.doesNotMatch(again.stderr(), /still be running/);
  });

  test("of a pure that was killed one may still be running: the model and the user are told once", async () => {
    const env = { PURE_HOME: tmp() };
    const cwd = tmp();
    let last;
    api.reply = (b) => {
      last = JSON.stringify(b.messages);
      return b.messages.length > 1
        ? { text: "it runs" }
        : { tool: { id: "t1", name: "shell", input: { command: until("go.txt"), description: "Start the \x1b[2Jserver", service: true } } };
    };
    const c = await client(["-C", cwd, "--save", ...allow], env);
    await c.run("serve it");
    const { session } = await c.ask({ type: "state" });
    c.kill("SIGKILL");
    await c.exited;
    // Opened by its client, and with the two options that do it at the start: each in a copy, as it is told once.
    for (const how of [undefined, "-c", "--resume"]) {
      const PURE_HOME = tmp();
      fs.cpSync(env.PURE_HOME, PURE_HOME, { recursive: true });
      const option = how === "--resume" ? [how, session] : how ? [how] : [];
      const again = await client(["-C", cwd, "--save", ...option, ...allow], { PURE_HOME });
      if (!how) await again.ask({ type: "open", id: session });
      await again.run("is it up?");
      await again.run("sure?");
      await again.close();
      assert.equal(last.match(/one may still be running:\\n- sh-\w{4}: Start the /g).length, 1, how);
      assert.equal(
        again.stderr().match(/one may still be running:\r?\n- sh-\w{4}: Start the \^\[\[2Jserver/g)?.length,
        1,
        `${how}: what the terminal gets`,
      );
    }
    fs.writeFileSync(path.join(cwd, "go.txt"), "");
  });

  test("once the client has closed its input, a command in the background has two minutes left", async () => {
    // Two minutes are over at once in this pure.
    const soon = "const s = globalThis.setTimeout; globalThis.setTimeout = (f, ms, ...a) => s(f, ms > 100_000 && ms <= 120_000 ? 50 : ms, ...a);";
    api.reply = (b) =>
      b.messages.length > 1 ? { text: "waiting" } : { tool: { id: "t1", name: "shell", input: { command: until("never"), background: true } } };
    const c = await client(["-C", tmp(), ...allow], { NODE_OPTIONS: `--import "data:text/javascript,${encodeURIComponent(soon)}"` });
    c.send({ type: "prompt", content: "test it" });
    await c.until((e) => e.type === "background_command");
    const closed = c.close();
    assert.equal((await c.until((e) => e.type === "background_command")).stoppedBy, "limit");
    await closed;
  });

  test("a sub-agent has the plain shell, and a one-shot run too", async () => {
    const plain = new Map();
    api.reply = (b) => {
      const sub = !names(b).includes("agent");
      plain.set(sub ? "sub" : "main", b.tools);
      if (sub || b.messages.length > 1) return { text: "done" };
      return { tool: { id: "a1", name: "agent", input: { agent: "general", task: "look" } } };
    };
    const c = await client(["-C", tmp(), "--allow", "exec,write"]);
    await c.run("go");
    await c.close();
    const described = (tools) => tools.find((t) => t.name === "shell").description;
    assert.ok(names({ tools: plain.get("main") }).includes("shell_stop"));
    assert.deepEqual(
      names({ tools: plain.get("sub") }).filter((n) => n.startsWith("shell")),
      ["shell"],
    );
    assert.equal(described(plain.get("sub")), shell.description);
    const run = await jsonRun(["-C", tmp(), "go"]);
    assert.equal(run.code, 0);
    assert.equal(described(plain.get("main")), shell.description);
  });
});

describe("a session's conversations", () => {
  /** A session whose first turn of a conversation starts a service. */
  function make(more = {}) {
    const cwd = tmp();
    const ends = [];
    const commands = new BackgroundCommands({ startMs: 0, onChange: (c) => c.endedAt && ends.push(c.stoppedBy) });
    const exec = {
      cwd,
      platform: "posix",
      shell: "bash",
      exec: (_command, { signal }) =>
        new Promise((resolve) =>
          signal.addEventListener("abort", () => resolve({ stdout: "", stderr: "", exitCode: null, killed: "interrupted" }), { once: true }),
        ),
    };
    const session = new AgentSession({
      agent: { executor: exec, tools: withCommands([shell], commands) },
      provider: "anthropic",
      api: undefined,
      providerWhy: "test",
      model: "m",
      effort: "high",
      compat: false,
      env: {},
      store: new SessionStore(tmp(), cwd),
      commands,
      ...more,
    });
    const client = fakeClient((_n, p) =>
      p.messages.length === 1
        ? { content: [toolUse("a", "shell", { command: "serve", service: true })], stop_reason: "tool_use" }
        : { content: [text("it runs")] },
    );
    session.agent = new Agent({ ...session.agent.options, client });
    return { session, commands, ends, client };
  }

  test("a new conversation ends those of the last, has its own, and a resumed one is told once", async () => {
    const { session, commands, ends } = make();
    session.newSession();
    await session.stream("serve it").result;
    session.save();
    const first = session.id;
    assert.equal(commands.list().length, 1);
    await session.reset();
    assert.deepEqual([ends, commands.list()], [["task"], []]);
    assert.equal(session.agent.options.background, commands, "the next conversation's agent hears of its own");
    await session.stream("serve it").result;
    assert.equal(commands.list().length, 1);
    await session.resume(session.store.meta(first));
    assert.deepEqual([ends, commands.list()], [["task", "task"], []]);
    assert.equal(session.agent.options.background, commands);
    const notices = () => session.agent.log.filter((e) => e.type === "notice" && e.source === "shell").length;
    await session.stream("and now?").result;
    await session.stream("sure?").result;
    assert.equal(notices(), 1);
  });

  test("with swarm mode on and off again the agent still hears of its commands", async () => {
    const swarm = { take() {}, wait: async () => false, stop: async () => {}, close: async () => {}, earlier() {}, saved() {}, list: () => [] };
    const { session, commands } = make({ swarm: () => ({ swarm, tools: [] }) });
    const end = async () => {
      await session.stream("serve it").result;
      const { id } = commands.list().at(-1);
      await commands.stopCommand(id);
      await session.stream("and now?").result;
      return session.agent.log.some((e) => e.type === "notice" && e.content.startsWith(`The background command ${id} was stopped`));
    };
    session.startSwarm();
    assert.equal(await end(), true);
    await session.stopSwarm();
    const { id } = commands.list().at(-1);
    assert.ok(id);
    assert.equal(session.agent.options.background, commands);
  });
});

describe("in the terminal", () => {
  const now = 1_800_000_000_000;
  before(() => mock.timers.enable({ apis: ["Date"], now }));
  after(() => mock.timers.reset());
  const info = (more) => ({ id: "sh-ab12", command: "npm test", service: false, startedAt: now - 65_000, ...more });
  const running = info({ description: "Run\n the tests" });
  const server = info({ id: "sh-cd34", command: "npm run dev", service: true });
  const failed = info({ id: "sh-ef56", endedAt: now - 53_000, exitCode: 1 });
  const stopped = info({ id: "sh-gh78", endedAt: now - 53_000, exitCode: null, stoppedBy: "model", command: "x\x1b[2J" });

  test("the key that moves a command leaves a look and the start of a service alone", async () => {
    const commands = new BackgroundCommands();
    const exec = (_, { signal }) =>
      new Promise((ok) => signal.addEventListener("abort", () => ok({ stdout: "", stderr: "", exitCode: null }), { once: true }));
    const ctx = {
      exec: { cwd: process.cwd(), platform: "posix", shell: "bash", exec },
      signal: new AbortController().signal,
      output() {},
      holdRest() {},
    };
    const call = (input) => commands.tools.find((t) => t.name === "shell").run(input, { ...ctx, background: commands });
    let started = false;
    const service = call({ command: "serve", service: true }).then(() => (started = true));
    await new Promise(setImmediate);
    assert.equal(moveWaited({ commands }), 0);
    await new Promise(setImmediate);
    assert.equal(started, false, "it still waits for the first output");
    const long = call({ command: "npm test" });
    await new Promise(setImmediate);
    assert.equal(moveWaited({ commands }), 1);
    assert.match(await long, /^The user moved it to the background/);
    await commands.close();
    await service;
    assert.equal(moveWaited({}), 0);
  });

  test("the rows beside the task, and what it waits for", () => {
    const of = (list, more) => besideNow({ commands: { list: () => list, ...more } });
    assert.equal(besideNow({}), undefined);
    assert.equal(of([failed]), undefined);
    assert.deepEqual(of([running, server, failed], { awaited: true }), {
      rows: [
        { name: "sh-ab12", doing: "1m 5s · Run the tests" },
        { name: "sh-cd34", doing: "service · npm run dev" },
      ],
      waiting: "background commands",
    });
  });

  test("/shells lists them and stops one", async () => {
    const said = [];
    const out = { print: (...l) => said.push(...l), note: (t) => said.push(t) };
    const asked = [];
    const list = [running, failed, stopped];
    const commands = { list: () => list, stopCommand: async (id) => (asked.push(id), id === running.id) };
    const say = async (arg, session = { commands }) => {
      said.length = 0;
      await shells.run({ out, session }, arg);
      return said.join("\n");
    };
    assert.equal(await say("", {}), "no commands in the background");
    assert.equal(
      await say(""),
      "sh-ab12  running · 1m 5s    Run the tests\nsh-ef56  exit code 1 · 12s  npm test\nsh-gh78  stopped · 12s      x^[[2J\n/shells stop <id>",
    );
    assert.equal(await say("stop sh-ab12"), "");
    assert.equal(await say("stop sh-ef56"), "sh-ef56 has ended already");
    assert.deepEqual(asked, ["sh-ab12", "sh-ef56"]);
    assert.equal(await say("stop sh-none"), "there is no background command sh-none");
    for (const arg of ["stop", "kill sh-ab12", "stop a b"]) assert.equal(await say(arg), "/shells · /shells stop <id>");
  });

  test("the line prompt says after a task which services go on", () => {
    assert.deepEqual(servicesRunning([running, server, { ...server, endedAt: now }]), [
      "sh-cd34 is still running: npm run dev · /shells stop sh-cd34",
    ]);
  });

  test("its end is a line of its own", () => {
    assert.equal(commandEnded(failed), "background command sh-ef56: exit code 1 · 12s · npm test");
    assert.match(commandTable([info({ service: true })])[0], /service, running · 1m 5s/);
  });
});

describe("the folder of their output", () => {
  test("is the conversation's, and one of its own without", () => {
    const root = tmp();
    let id = "abc";
    const dir = commandOutput(root, () => id);
    assert.equal(dir(), path.join(root, "abc"));
    id = null;
    assert.match(path.relative(root, dir()), /^unsaved-[0-9a-f]{12}$/);
    const file = path.join(root, "a.jsonl");
    assert.match(outputFolder({ id: null, file }), /^file-[0-9a-f]{12}$/);
    assert.equal(outputFolder({ id: null, file }), outputFolder({ id: null, file: path.join(root, "x", "..", "a.jsonl") }));
    assert.notEqual(outputFolder({ id: null, file }), outputFolder({ id: null, file: `${file}2` }));
    assert.deepEqual([outputFolder({ id: "abc" }), outputFolder({ id: null })], ["abc", null]);
  });

  test("old output goes, with the folder that is empty then; anything else stays", async () => {
    const root = tmp();
    const write = (name, days) => {
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "");
      const at = new Date(Date.now() - days * 86_400_000);
      fs.utimesSync(file, at, at);
    };
    write("old/sh-aaaa.txt", 8);
    write("mixed/sh-aaaa.txt", 8);
    write("mixed/sh-bbbb.txt", 6);
    write("other/notes.txt", 8);
    write("sh-cccc.txt", 8);
    await pruneCommandOutput(root);
    await pruneCommandOutput(path.join(root, "not-there"));
    const left = fs.readdirSync(root, { recursive: true }).map((f) => f.replaceAll("\\", "/"));
    assert.deepEqual(left.sort(), ["mixed", "mixed/sh-bbbb.txt", "other", "other/notes.txt", "sh-cccc.txt"]);
  });
});

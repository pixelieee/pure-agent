// The approvals of a front end (modes/approvals.ts): the gate, the "always" rules, and what they do to calls that wait.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Agent } from "@pure-agent/core";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";
import { Approvals, isBash } from "../dist/modes/approvals.js";

const shell = (id, command, more) => ({ type: "approval_request", id, name: "shell", input: { command }, permission: "exec", ...more });
const write = (id, more) => ({ type: "approval_request", id, name: "write", input: { path: "a", content: "" }, permission: "write", ...more });
const fetch = (id) => ({ type: "approval_request", id, name: "mcp__web__fetch", input: { url: "x" }, permission: "exec" });
const yes = (id) => ({ type: "approve", id, allow: true });

/** Approvals with these calls waiting; `sent` has the answers. */
function setup(requests = [], { mode = "ask", bash = true, onlyReads = (command) => command === "ls" } = {}) {
  const sent = [];
  const modes = [];
  const a = new Approvals(
    (answer) => sent.push(answer),
    bash,
    mode,
    (m) => modes.push(m),
    () => onlyReads,
  );
  for (const r of requests) a.ask(r);
  return { a, sent, modes };
}
const gate = (a, r) => a.gate(r.permission, r, r.reason);

describe("approvals", () => {
  test("a new mode answers the waiting calls once they are settled: runs, still asks, or refuses", () => {
    const calls = [shell("s", "ls"), write("w"), write("p", { reason: "a protected path" })];
    const after = (mode) => {
      const { a, sent } = setup(calls);
      a.mode = mode;
      assert.deepEqual(sent, [], "a mode alone answers nothing");
      a.settle();
      return [sent, ["s", "w", "p"].filter((id) => a.waits(id))];
    };
    assert.deepEqual(after("ask"), [[], ["s", "w", "p"]]);
    assert.deepEqual(after("accept-edits"), [[yes("w")], ["s", "p"]]);
    assert.deepEqual(after("auto"), [[yes("s"), yes("w")], ["p"]]);
    const deny = (id) => ({ type: "approve", id, allow: false, reason: "plan mode: propose the change instead" });
    assert.deepEqual(after("plan"), [[yes("s"), deny("w"), deny("p")], []]);
  });

  test("plan mode runs a command that only reads; not another, one that a hook asks about, or another tool's", () => {
    const { a } = setup([], { mode: "plan" });
    assert.equal(gate(a, shell("1", "ls")), true);
    assert.match(
      gate(a, shell("2", "npm test")).deny,
      /^plan mode: propose the change instead \(the only commands that run are those known to just read/,
    );
    assert.equal(typeof gate(a, shell("3", "ls", { reason: "a hook" })), "object");
    assert.equal(typeof gate(a, { ...fetch("4"), input: { command: "ls" } }), "object");
    const none = new Approvals(() => {}, true, "plan");
    assert.equal(typeof gate(none, shell("5", "ls")), "object", "no command at all without the check");
    assert.match(a.task("go")[1].text, /except those that only read files/);
    assert.match(none.task("go")[1].text, /Edits and commands are denied/, "and the model is told so");
    assert.equal(setup().a.task("go"), "go");
  });

  test("plan mode goes by the check as it is at each call and task: a hook that comes later counts", () => {
    let check = (command) => command === "ls";
    const a = new Approvals(
      () => {},
      true,
      "plan",
      undefined,
      () => check,
    );
    assert.equal(gate(a, shell("1", "ls")), true);
    check = undefined;
    assert.equal(typeof gate(a, shell("2", "ls")), "object");
    assert.match(a.task("go")[1].text, /Edits and commands are denied/);
  });

  test("a worker's command does not run unasked in plan mode, also one that waited when the mode came", () => {
    const { a, sent } = setup();
    const { name, input, permission } = shell("1", "ls");
    const ls = (id) => a.gate(permission, { id, name, input }, undefined, "w1");
    assert.equal(ls("1"), "ask");
    a.ask(shell("1", "ls"));
    a.mode = "plan";
    a.settle();
    assert.deepEqual(
      sent.map(({ id, allow }) => [id, allow]),
      [["1", false]],
    );
    assert.equal(typeof ls("2"), "object");
    assert.equal(gate(a, shell("3", "ls")), true, "the agent's own does");
  });

  test("in plan mode a tool that may ask does, while a command that only reads runs", () => {
    const { a } = setup([], { mode: "plan" });
    const { name, input, permission } = fetch("1");
    assert.equal(a.gate(permission, { id: "1", name, input }, undefined, undefined, true), "ask");
    assert.equal(gate(a, shell("2", "ls")), true);
    assert.equal(typeof gate(a, shell("3", "rm x")), "object");
  });

  test("the tools of a server that was closed or changed: no lasting yes counts for them, and their waiting calls are refused", () => {
    const { a, sent } = setup([fetch("1"), shell("s", "ls")]);
    a.answer("1", { allow: true, always: true });
    assert.equal(gate(a, fetch("2")), true);
    a.ask({ ...fetch("3"), name: "mcp__web__other" });
    a.ask({ ...fetch("4"), name: "mcp__web2__fetch" });
    a.forgetTools("mcp__web__");
    assert.equal(gate(a, fetch("5")), "ask");
    assert.deepEqual([a.waits("3"), a.waits("4"), a.waits("s")], [false, true, true]);
    assert.deepEqual([sent.at(-1).id, sent.at(-1).allow], ["3", false]);
    assert.match(sent.at(-1).reason, /^The server of this tool was closed or changed\./, "not that the user refused it");
  });

  test("always, a command: its prefix from then on, for the calls that wait too, whoever made them", () => {
    const { a, sent } = setup([
      shell("1", "git diff --stat"),
      shell("w:1", "git diff HEAD"),
      shell("2", "git push"),
      shell("3", "git diff; rm -rf x"),
    ]);
    a.answer("1", { allow: true, always: true });
    assert.deepEqual(sent, [yes("1"), yes("w:1")]);
    assert.deepEqual([a.waits("2"), a.waits("3")], [true, true]);
    assert.equal(gate(a, shell("4", "git diff a b")), true);
    assert.equal(gate(a, shell("4", "git diff a > b")), "ask");
    assert.equal(gate(a, shell("4", "git diff .git/config", { reason: "a hook" })), "ask");
    a.mode = "plan";
    assert.equal(typeof gate(a, shell("4", "git diff a b")), "object", "plan mode refuses what a rule covers");
  });

  test("always, a chain: a rule for each command, and the chains that wait and are covered run; only in bash", () => {
    const chain = "git diff && echo a && node --version";
    const { a, sent } = setup([shell("1", chain), shell("w:1", "echo b; git diff c"), shell("2", "git diff; git push")]);
    assert.equal(a.always(shell("1", chain)).text, "git diff …, echo …, node --version");
    a.answer("1", { allow: true, always: true });
    assert.deepEqual([sent, a.waits("2")], [[yes("1"), yes("w:1")], true]);
    assert.equal(gate(a, shell("3", "echo a | sh")), "ask");

    const other = setup([shell("1", chain)], { bash: false });
    assert.equal(other.a.always(shell("1", chain)).text, chain);
    other.a.answer("1", { allow: true, always: true });
    assert.deepEqual(
      [chain, "echo a", "git diff"].map((c) => gate(other.a, shell("2", c))),
      [true, "ask", "ask"],
    );
  });

  test("bash is bash: not PowerShell, and not another shell that the settings name", () => {
    assert.deepEqual([isBash("bash"), isBash("bash", "C:\\Git\\bin\\bash.exe"), isBash("bash", "bash")], [true, true, true]);
    assert.deepEqual(
      [isBash("PowerShell"), isBash("bash", "/usr/bin/fish"), isBash("bash", "/bin/zsh"), isBash("bash", "/x/notbash")],
      [false, false, false, false],
    );
  });

  test("always, a command with an option before its subcommand: only that command", () => {
    const { a, sent } = setup([shell("1", "git -C dir status"), shell("2", "git push"), shell("3", "git -C dir push")]);
    a.answer("1", { allow: true, always: true });
    assert.deepEqual(sent, [yes("1")]);
    assert.equal(gate(a, shell("4", "git -C dir status")), true);
  });

  test("always, an edit: accept-edits mode; another tool: that tool; a hook's ask: nothing", () => {
    const edits = setup([write("1"), write("2"), shell("3", "ls")]);
    edits.a.answer("1", { allow: true, always: true });
    assert.deepEqual([edits.sent, edits.a.mode, edits.modes], [[yes("1"), yes("2")], "accept-edits", ["accept-edits"]]);

    const tool = setup([fetch("1"), fetch("2"), shell("3", "ls")]);
    tool.a.answer("1", { allow: true, always: true });
    assert.deepEqual([tool.sent, tool.a.mode], [[yes("1"), yes("2")], "ask"]);
    assert.equal(gate(tool.a, fetch("4")), true);

    const hook = setup([write("1", { reason: "a protected path" }), write("2")]);
    hook.a.answer("1", { allow: true, always: true });
    assert.deepEqual([hook.sent, hook.a.mode, hook.a.waits("2")], [[yes("1")], "ask", true]);
  });

  test("always, for one of two sub-agents that ask: the rule is of the call that was answered", async () => {
    const ran = [];
    const run = {
      name: "shell",
      description: "d",
      permission: "exec",
      inputSchema: { type: "object" },
      run: async (i) => (ran.push(i.command), "ok"),
    };
    const client = fakeClient((_, { messages: [first, ...more] }) => {
      const command = typeof first.content === "string" ? first.content : first.content[0].text;
      return more.length ? { content: [text("ok")] } : { stop_reason: "tool_use", content: [toolUse("call_1_0", "shell", { command })] };
    });
    const worker = new Agent({ client, tools: [run] }).asTool({ name: "worker", description: "d" });
    const commands = ["git status", "npm publish"];
    const starts = commands.map((task, i) => toolUse(`call_1_${i}`, "worker", { task }));
    const a = new Approvals((answer) => task.send(answer), true);
    const lead = new Agent({
      client: fakeClient((n) => (n === 1 ? { stop_reason: "tool_use", content: starts } : { content: [text("done")] })),
      // As the `agent` tool: starting one asks nothing, so both run at once.
      tools: [{ ...worker, permission: "read" }],
      canUseTool: (call, tool, _, opts) => a.gate(tool.permission, call, opts?.ask),
    });
    const task = lead.stream("go");
    const asked = new Map();
    for await (const { event } of task) {
      if (event.type !== "approval_request") continue;
      a.ask(event);
      asked.set(event.input.command, event.id);
      if (asked.size < 2) continue;
      a.answer(asked.get("git status"), { allow: true, always: true });
      assert.equal(a.waits(asked.get("npm publish")), true, "the other call still waits");
      a.answer(asked.get("npm publish"), { allow: false });
    }
    await task.result;
    assert.deepEqual(ran, ["git status"]);
    assert.equal(gate(a, shell("x", "git status")), true);
    assert.equal(gate(a, shell("x", "npm publish")), "ask");
  });

  test('a worker\'s MCP call asks each time, whatever "always" was said to; the mode still counts', () => {
    const { a } = setup([fetch("1")]);
    a.answer("1", { allow: true, always: true });
    const workers = () => a.gate("exec", fetch("2"), undefined, "w1");
    assert.deepEqual([gate(a, fetch("2")), workers()], [true, "ask"]);
    a.mode = "auto";
    assert.equal(workers(), true);
  });

  test("a worker's MCP call that waits: a new mode answers it, no rule does, and what a hook asks about goes on waiting", () => {
    const each = "a worker's MCP calls ask each time";
    /** The mode's answers to three calls of a worker: one by itself, one that a hook asks about, one whose hook says the same words. */
    const after = (change) => {
      const { a, sent } = setup();
      for (const [id, hook] of [
        ["w", undefined],
        ["h", "a protected path"],
        ["s", each],
      ]) {
        assert.equal(a.gate("exec", fetch(id), hook, "w1"), "ask");
        assert.equal(a.ask({ ...fetch(id), reason: hook ?? each }), true);
      }
      change(a);
      return sent;
    };
    const set = (mode) => (a) => {
      a.mode = mode;
      a.settle();
    };
    assert.deepEqual(after(set("accept-edits")), []);
    assert.deepEqual(after(set("auto")), [yes("w")]);
    assert.deepEqual(
      after(set("plan")).map((s) => [s.id, s.allow]),
      [
        ["w", false],
        ["h", false],
        ["s", false],
      ],
    );
    const always = (a) => {
      a.ask(fetch("own"));
      a.answer("own", { allow: true, always: true });
    };
    assert.deepEqual(after(always), [yes("own")], "always, for the session's own tool of that name");
  });

  test('a tool that may ask in plan mode: asks there whatever "always" was said to, and one yes is for one call', () => {
    const { a, sent } = setup([fetch("1")]);
    const may = (id) => a.gate("exec", fetch(id), undefined, undefined, true);
    a.answer("1", { allow: true, always: true });
    assert.equal(may("2"), true);
    a.mode = "plan";
    assert.equal(typeof gate(a, fetch("2")), "object", "refused without the setting");
    assert.equal(may("2"), "ask");
    const shown = a.shown(fetch("2"));
    assert.deepEqual([shown.reason, a.always(shown)], ["in plan mode this tool asks each time", undefined]);
    assert.equal(a.ask(fetch("2")), true);
    const other = { ...fetch("3"), name: "mcp__web__open" };
    assert.equal(a.gate("exec", other, undefined, undefined, true), "ask");
    a.ask(other);
    a.answer("3", { allow: true, always: true });
    a.gate("exec", { ...other, id: "4" }, undefined, undefined, true);
    a.ask({ ...other, id: "4" });
    assert.deepEqual([sent, a.waits("2")], [[yes("1"), yes("3")], true]);
    a.mode = "ask";
    assert.equal(gate(a, other), "ask", "no rule was made in plan mode");
    a.answer("4", { allow: true, always: true });
    assert.equal(gate(a, other), "ask", "nor by an answer in another mode, as the call asked without an always");
  });

  test("a call that waits when plan mode is set goes on waiting if its tool may ask there, and is refused if not", () => {
    const { a, sent } = setup();
    assert.deepEqual([a.gate("exec", fetch("may"), undefined, undefined, true), gate(a, fetch("not"))], ["ask", "ask"]);
    assert.equal(a.gate("exec", fetch("hook"), "a hook", undefined, true), "ask");
    a.ask(a.shown(fetch("may")));
    a.ask(fetch("not"));
    a.ask({ ...fetch("hook"), reason: "a hook" });
    a.mode = "plan";
    a.settle();
    assert.deepEqual(
      sent.map((s) => [s.id, s.allow]),
      [["not", false]],
    );
    assert.deepEqual([a.waits("may"), a.waits("hook")], [true, true]);
    a.mode = "auto";
    a.settle();
    assert.deepEqual([sent.slice(1), a.waits("hook")], [[yes("may")], true]);
  });

  test("a hook's question goes on waiting in a new mode, also when a worker's call with its id was let ask and never did", () => {
    const { a, sent } = setup();
    assert.equal(a.gate("exec", fetch("same"), undefined, "w1"), "ask");
    assert.equal(a.gate("exec", fetch("same"), "a protected path", "w1"), "ask");
    a.ask({ ...fetch("same"), reason: "a protected path" });
    a.mode = "auto";
    a.settle();
    assert.deepEqual([sent, a.waits("same")], [[], true]);
  });

  test("a denial, and an answer to a call that does not wait, make no rule", () => {
    const { a, sent } = setup([shell("1", "ls"), shell("2", "ls")]);
    a.answer("1", { allow: false, always: true, reason: "no" });
    a.answer("x", { allow: true, always: true });
    const said = "The user refused this call, so it did not run. Their reason: no";
    assert.deepEqual(sent, [{ type: "approve", id: "1", allow: false, reason: said }]);
    assert.equal(gate(a, shell("3", "ls")), "ask");
  });

  test("an answer is for the call that waits: a second one under its id is refused, and one that is over gets none", () => {
    const { a, sent } = setup();
    assert.equal(a.ask(shell("1", "git status")), true);
    assert.equal(a.ask(shell("1", "npm publish")), false);
    assert.deepEqual(
      sent.splice(0).map((s) => [s.id, s.allow]),
      [["1", false]],
    );
    a.answer("1", { allow: true, always: true });
    a.answer("1", { allow: true });
    assert.deepEqual(sent, [yes("1")]);
    assert.equal(gate(a, shell("2", "git status")), true);
    assert.equal(gate(a, shell("2", "npm publish")), "ask", "the rule is of the call that waited");
    for (const change of [(b) => ((b.a.mode = "auto"), b.a.settle()), (b) => b.a.denyAll("closed")]) {
      const b = setup([shell("1", "git status"), write("1", { reason: "a protected path" })]);
      b.sent.length = 0;
      change(b);
      assert.equal(b.sent.length, 1);
      assert.equal(b.a.waits("1"), false);
    }
  });

  test("a call that asked just before the mode or a rule changed is decided by the new one", () => {
    const { a, sent } = setup([shell("1", "ls")]);
    a.answer("1", { allow: true, always: true });
    a.ask(shell("2", "ls -la"));
    assert.deepEqual([sent.at(-1), a.waits("2")], [yes("2"), false]);
  });

  test("what was dropped or belongs to a task that is over gets no answer", () => {
    const { a, sent } = setup([shell("1", "ls"), shell("2", "ls"), shell("3", "ls")]);
    a.drop("1");
    a.denyAll("closed");
    assert.deepEqual(
      sent.map((s) => [s.id, s.allow, s.reason]),
      [
        ["2", false, "closed"],
        ["3", false, "closed"],
      ],
    );
    a.ask(shell("4", "ls"));
    a.clear();
    a.mode = "auto";
    a.settle();
    assert.equal(sent.length, 2);
  });
});

// InteractionGate and main composition-root invariants: safe headless defaults before mode binding,
// immutable mode handler binding, SessionHandle lifecycle safety, startup signals, and CLI wiring.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Agent } from "@pure-agent/core";
import { HEADLESS_DENIAL, HEADLESS_DISMISSAL, InteractionGate } from "../dist/modes/interaction-gate.js";
import { AgentSession } from "../dist/session/agent-session.js";
import { askUserTool } from "../dist/session/ask-user.js";
import { cacheKey } from "../dist/session/model-cache.js";
import { protectedDenial, protectedReason } from "../dist/session/protected-paths.js";
import { SessionStore } from "../dist/session/store.js";
import { api, baseURL, client, jsonRun, toolThenDone } from "./cli-harness.mjs";
import { startPure } from "./start-pure.mjs";

const mainSourcePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/main.ts");
const tempDirs = [];
const tmp = () => (tempDirs.push(fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-gate-")))), tempDirs.at(-1));
after(() => tempDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

const scriptedProvider = (responses) => {
  let i = 0;
  const sample = async (req) => ({
    id: `m_${++i}`,
    type: "message",
    role: "assistant",
    model: req.model,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
    ...responses[Math.min(i - 1, responses.length - 1)],
  });
  return { name: "fake", sample };
};

const captureError = (fn) => {
  try {
    fn();
    return null;
  } catch (err) {
    return err;
  }
};

const sessionDefaults = (overrides = {}) => {
  const cwd = tmp();
  const api = scriptedProvider([{ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }]);
  return {
    provider: "openai",
    api,
    providerWhy: "test",
    model: "m1",
    effort: "high",
    compat: false,
    env: {},
    store: new SessionStore(tmp(), cwd),
    cwd,
    ...overrides,
  };
};

describe("InteractionGate (#402)", () => {
  test("headless defaults handle approve, protected-path ask, askUser, swarmNote, and detached permissionMode before binding (#402)", () => {
    const gate = new InteractionGate();
    const signal = new AbortController().signal;
    const call = { id: "t1", name: "write", input: { path: "a.txt", content: "x" } };
    const tool = { name: "write", permission: "write" };
    const readMode = gate.permissionMode;

    assert.deepEqual(gate.approve(call, tool, signal), { deny: HEADLESS_DENIAL });
    const protectedAsk = protectedReason({ rel: ".git/config", name: ".git" });
    assert.deepEqual(gate.approve(call, tool, signal, { ask: protectedAsk }), { deny: protectedDenial(protectedAsk) });
    assert.deepEqual(gate.askUser([{ question: "Continue?" }], signal), { dismissed: true, reason: HEADLESS_DISMISSAL });
    assert.doesNotThrow(() => gate.swarmNote("worker done"));
    assert.equal(readMode(), "ask");
  });

  test("bind updates previously captured callbacks immutably and ignores self-binding on every handler (#402)", () => {
    const gate = new InteractionGate();
    const signal = new AbortController().signal;
    const call = { id: "t2", name: "write", input: {} };
    const tool = { name: "write", permission: "write" };
    const [approveRef, askUserRef, noteRef, modeRef] = [gate.approve, gate.askUser, gate.swarmNote, gate.permissionMode];

    const notes = [];
    let mode = "plan";
    gate.bind({ approve: () => true, swarmNote: (text) => notes.push(text), permissionMode: () => mode });

    assert.equal(approveRef(call, tool, signal), true);
    assert.deepEqual(askUserRef([{ question: "Q?" }], signal), { dismissed: true, reason: HEADLESS_DISMISSAL });
    noteRef("worker finished");
    assert.deepEqual(notes, ["worker finished"]);
    assert.equal(modeRef(), "plan");

    gate.bind({ approve: gate.approve, askUser: gate.askUser, swarmNote: gate.swarmNote, permissionMode: gate.permissionMode });
    assert.equal(approveRef(call, tool, signal), true);
    mode = "auto";
    assert.equal(modeRef(), "auto");
  });

  test("attach wires ModeContext properties and approvals.mode directly to the gate without recursion on snapshots or wraps (#402)", () => {
    const gate = new InteractionGate();
    const signal = new AbortController().signal;
    const call = { id: "t3", name: "write", input: {} };
    const tool = { name: "write", permission: "write" };
    const ctx = { approve: gate.approve, askUser: gate.askUser, swarmNote: gate.swarmNote, approvals: { mode: "ask" } };
    gate.attach(ctx);

    const notes = [];
    ctx.approve = () => true;
    ctx.askUser = () => "client";
    ctx.swarmNote = (text) => notes.push(text);
    ctx.approvals.mode = "plan";

    assert.equal(gate.approve(call, tool, signal), true);
    assert.equal(gate.askUser([{ question: "Q?" }], signal), "client");
    gate.swarmNote("worker ready");
    assert.deepEqual(notes, ["worker ready"]);
    assert.equal(gate.permissionMode(), "plan");

    const snapshot = { ...ctx };
    const seen = [];
    ctx.approve = (c, t, s, o) => (seen.push(c.id), snapshot.approve(c, t, s, o));
    assert.equal(gate.approve(call, tool, signal), true);
    assert.deepEqual(seen, ["t3"]);
  });

  test("Agent wired to InteractionGate denies write calls and dismisses ask_user safely before mode binding, then uses bound handlers (#402)", async () => {
    const gate = new InteractionGate();
    let ran = 0;
    const writeTool = {
      name: "demo_write",
      description: "writes",
      permission: "write",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      async run() {
        ran++;
        return "written";
      },
    };
    const provider = scriptedProvider([
      {
        content: [
          { type: "tool_use", id: "c1", name: "demo_write", input: {} },
          {
            type: "tool_use",
            id: "c2",
            name: "ask_user",
            input: { questions: [{ question: "Pick one?", header: "Choice", options: [{ label: "A" }, { label: "B" }] }] },
          },
        ],
        stop_reason: "tool_use",
      },
      { content: [{ type: "text", text: "done headless" }], stop_reason: "end_turn" },
    ]);

    const agent = new Agent({ provider, model: "m1", cwd: tmp(), tools: [writeTool, askUserTool], canUseTool: gate.approve, askUser: gate.askUser });
    const events = [];
    for await (const env of agent.stream("try tools")) events.push(env.event);
    assert.equal(ran, 0);
    const writeResult = events.find((e) => e.type === "tool_result" && e.id === "c1");
    assert.ok(writeResult?.isError && String(writeResult.output).includes(HEADLESS_DENIAL));
    const askResult = events.find((e) => e.type === "tool_result" && e.id === "c2");
    assert.ok(askResult && String(askResult.output).toLowerCase().includes("nobody can answer"));

    gate.bind({ approve: () => true });
    const boundAgent = agent.continueWith({
      provider: scriptedProvider([
        { content: [{ type: "tool_use", id: "c3", name: "demo_write", input: {} }], stop_reason: "tool_use" },
        { content: [{ type: "text", text: "done bound" }], stop_reason: "end_turn" },
      ]),
    });
    for await (const _env of boundAgent.stream("write now")) {
      // consume run
    }
    assert.equal(ran, 1);
  });

  test("AgentSession passes narrow SessionHandle to agent factory, rejects premature agent(), and snapshots swarm option (#402)", async () => {
    const { cwd, ...base } = sessionDefaults();
    const seen = {
      idDuringInit: undefined,
      prematureError: null,
      handleAgentAfterInit: null,
      renewSession: null,
      swarmSession: null,
      observedId: null,
      notices: [],
    };
    const options = {
      ...base,
      agent: (s) => {
        seen.idDuringInit = s.id();
        seen.prematureError = captureError(() => s.agent());
        return {
          cwd,
          tools: [],
          hooks: [
            {
              name: "probe",
              event: "UserPromptSubmit",
              run: () => ((seen.observedId = s.id()), (seen.handleAgentAfterInit = s.agent()), s.notify("hook-note"), undefined),
            },
          ],
        };
      },
      swarm: (_dir, _past, s) => {
        seen.swarmSession = s;
        return { swarm: { list: () => [], earlier: () => "", saved: () => {}, close: async () => {}, moveTo: () => {} }, tools: [] };
      },
      renew: (s) => ((seen.renewSession = s), undefined),
    };

    const session = new AgentSession(options);
    session.notify = (text) => seen.notices.push(text);
    delete options.swarm;

    assert.equal(seen.idDuringInit, null);
    assert.match(String(seen.prematureError?.message), /still initializing/);
    session.newSession();
    await session.stream("hello").result;
    assert.equal(seen.renewSession, session);
    assert.equal(seen.observedId, session.id);
    assert.equal(seen.handleAgentAfterInit, session.agent);
    assert.deepEqual(seen.notices, ["hook-note"]);

    session.startSwarm();
    assert.equal(seen.swarmSession, session);
    await session.stopSwarm();
  });

  test("SessionHandle.agent() stays unavailable during recall/fitAgent and after failed construction (#402)", () => {
    const { cwd, ...base } = sessionDefaults({ model: "m-low" });
    const cacheFile = path.join(tmp(), "models.json");
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({ [cacheKey("openai", {})]: [{ id: "m-low", provider: "openai", contextWindow: 8000, efforts: ["low"] }] }),
      "utf8",
    );

    let [savedHandle, recallSeen, recallError, fitProbed, fitError] = [undefined, false, null, false, null];
    const probeTool = {
      get name() {
        if (recallSeen && savedHandle) {
          fitProbed = true;
          fitError = captureError(() => savedHandle.agent());
        }
        return "probe_tool";
      },
      description: "probe",
      permission: "read",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      async run() {
        return "ok";
      },
    };
    const env = {
      get OPENAI_BASE_URL() {
        if (savedHandle) (recallSeen = true), (recallError = captureError(() => savedHandle.agent()));
        return undefined;
      },
    };
    const session = new AgentSession({ ...base, modelCache: cacheFile, env, agent: (s) => ((savedHandle = s), { cwd, tools: [probeTool] }) });
    assert.match(String(recallError?.message), /still initializing/);
    assert.equal(fitProbed, true);
    assert.match(String(fitError?.message), /still initializing/);
    assert.equal(session.effortUsed, "low");
    assert.equal(savedHandle.agent(), session.agent);

    let failedHandle;
    const failEnv = {
      get OPENAI_BASE_URL() {
        throw new Error("recall boom");
      },
    };
    assert.throws(
      () => new AgentSession({ ...base, modelCache: cacheFile, env: failEnv, agent: (s) => ((failedHandle = s), { cwd, tools: [] }) }),
      /recall boom/,
    );
    assert.throws(() => failedHandle.agent(), /still initializing/);
  });

  test("main registers startup-safe SIGINT/SIGTERM before session init and rebinds to active tasks (#402)", async () => {
    const [cwd, home, preloadDir] = [tmp(), tmp(), tmp()];
    const skillsDir = path.join(home, "skills");
    fs.mkdirSync(skillsDir, { recursive: true });
    const runWithPreload = (preloadCode, args, onSpawn) =>
      new Promise((resolve, reject) => {
        const preloadPath = path.join(preloadDir, `preload-${Math.random().toString(16).slice(2)}.mjs`);
        fs.writeFileSync(preloadPath, preloadCode, "utf8");
        const child = startPure(args, {
          nodeArgs: ["--import", pathToFileURL(preloadPath).href],
          env: { PURE_HOME: home, HOME: home, USERPROFILE: home, OPENAI_BASE_URL: "", ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: baseURL },
          stdio: ["pipe", "pipe", "pipe", "ipc"],
        });
        child.stdin.end();
        let [stdout, stderr] = ["", ""];
        child.stdout.on("data", (d) => (stdout += d));
        child.stderr.on("data", (d) => (stderr += d));
        child.on("error", reject).on("close", (code) => resolve({ code, stdout, stderr }));
        onSpawn?.(child);
      });

    const startupPreload = (signal) =>
      `import fs from "node:fs"; import path from "node:path"; const target = path.resolve(${JSON.stringify(skillsDir)}); const orig = fs.readdirSync; let fired = false; fs.readdirSync = function (p, ...r) { if (!fired && path.resolve(String(p)) === target) { fired = true; process.stderr.write("COUNTS:" + process.listenerCount("SIGINT") + "," + process.listenerCount("SIGTERM") + "\\n"); process.emit(${JSON.stringify(signal)}); } return orig.call(this, p, ...r); };`;
    for (const [signal, expectedCode] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ]) {
      const startup = await runWithPreload(startupPreload(signal), ["--json", "--no-session", "-C", cwd, "hi"]);
      assert.match(startup.stderr, /COUNTS:1,1/);
      assert.equal(startup.code, expectedCode, startup.stderr);
    }

    const ipcPreload = `process.on("message", (sig) => { if (sig === "SIGINT" || sig === "SIGTERM") process.emit(sig); });`;
    for (const [signal, expectedCode] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ]) {
      let activeChild;
      api.reply = () => new Promise(() => activeChild.send(signal));
      const res = await runWithPreload(ipcPreload, ["--json", "--no-session", "-C", cwd, "wait"], (c) => (activeChild = c));
      assert.equal(res.code, expectedCode, res.stderr);
      const done = res.stdout
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .find((e) => e.event?.type === "done");
      assert.equal(done?.event.stopReason, "interrupted");
    }
  });

  test("CLI composition root routes headless --json denials and --rpc interactive approvals through InteractionGate (#402)", async () => {
    const [cwd, home] = [tmp(), tmp()];
    const target = path.join(cwd, "out.txt");
    const env = { PURE_HOME: home, HOME: home, USERPROFILE: home };

    api.reply = toolThenDone({ id: "h1", name: "write", input: { path: target, content: "no" } });
    const headless = await jsonRun(["--no-session", "-C", cwd, "write file"], env);
    assert.equal(headless.code, 0, headless.stderr);
    const denied = headless.output.find((e) => e.event?.type === "tool_result" && e.event.id === "h1");
    assert.ok(denied?.event.isError && String(denied.event.output).includes(HEADLESS_DENIAL));
    assert.equal(fs.existsSync(target), false);

    api.reply = toolThenDone({ id: "r1", name: "write", input: { path: target, content: "yes" } });
    const c = await client(["--no-session", "-C", cwd], env);
    try {
      c.send({ type: "prompt", content: "write file" });
      const req = await c.until((m) => m.event?.type === "approval_request" && m.event.id === "r1");
      assert.equal(req.event.name, "write");
      c.send({ type: "approve", id: "r1", allow: true });
      await c.until((m) => m.event?.type === "done");
      assert.equal(fs.readFileSync(target, "utf8"), "yes");
    } finally {
      await c.close();
    }
  });

  test("main.ts contains no context! non-null assertions or late-assigned context/session declarations (#402)", () => {
    const src = fs.readFileSync(mainSourcePath, "utf8");
    assert.equal(/\bcontext!/.test(src), false, "main.ts must not use context! non-null assertions");
    assert.equal(/\blet\s+context\b/.test(src), false, "main.ts must not declare late-assigned let context");
    assert.equal(/\blet\s+session\b/.test(src), false, "main.ts must not declare late-assigned let session");
  });
});

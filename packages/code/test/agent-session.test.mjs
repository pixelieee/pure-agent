// AgentSession, the facade every mode drives: tasks, saving, switching models, resuming. A fake provider, a temp store.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { AgentSession } from "../dist/session/agent-session.js";
import { SessionStore } from "../dist/session/store.js";

const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-session-")));

/** A provider that answers every turn with "ok <model>", and records the requests. */
function fakeProvider(name = "fake") {
  const requests = [];
  return {
    name,
    requests,
    async sample(req) {
      requests.push({ ...req, messages: structuredClone(req.messages) });
      return {
        id: "m",
        type: "message",
        role: "assistant",
        model: req.model,
        content: [{ type: "text", text: `ok ${req.model}` }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    },
  };
}

function make(extra = {}) {
  const cwd = tmp();
  const api = fakeProvider();
  const session = new AgentSession({
    agent: { cwd, tools: [] },
    provider: "openai",
    api,
    providerWhy: "test",
    model: "m1",
    effort: "high",
    compat: false,
    env: {},
    store: new SessionStore(tmp(), cwd),
    ...extra,
  });
  return { session, api, cwd };
}

describe("AgentSession", () => {
  test("runs tasks on its agent and saves them to the store once it has an id", async () => {
    const { session, api } = make();
    assert.equal(session.label, "openai/m1");
    assert.equal(session.id, null);
    session.newSession();
    const id = session.id;
    const r = await session.agent.run("hi");
    assert.equal(r.result, "ok m1");
    session.save();
    const [meta] = session.store.list();
    assert.equal(meta.id, id);
    assert.equal(meta.model, "openai/m1");
    assert.equal(api.requests[0].effort, "high");
  });

  test("switching model or effort keeps the conversation and the provider", async () => {
    const { session, api } = make();
    await session.agent.run("one");
    session.switchModel("m2");
    assert.equal(session.label, "openai/m2");
    assert.equal(session.setEffort("low"), "low");
    await session.agent.run("two");
    const last = api.requests.at(-1);
    assert.equal(last.model, "m2");
    assert.equal(last.effort, "low");
    assert.equal(last.messages.length, 3); // one, ok m1, two
    assert.throws(() => session.switchModel("openai/"), /which model\?/);
    assert.throws(() => session.switchModel("ark/x"), /needs ARK_API_KEY/);
    assert.equal(session.providerName, "openai");
  });

  test("reset starts a new saved session; resume loads one and draws it once", async () => {
    const { session } = make();
    session.newSession();
    const first = session.id;
    await session.agent.run("remember me");
    session.save();
    session.reset();
    assert.notEqual(session.id, first);
    assert.equal(session.agent.log.length, 0);
    session.resume(session.store.find(first));
    assert.equal(session.id, first);
    assert.equal(session.agent.log[0].content, "remember me");
    assert.ok(session.replay().length > 0);
    assert.equal(session.replay(), undefined);
  });

  test("with --session the conversation lives in that file", async () => {
    const file = path.join(tmp(), "s.jsonl");
    const { session } = make({ file });
    session.newSession();
    assert.equal(session.id, null);
    await session.agent.run("in a file");
    session.save();
    assert.match(fs.readFileSync(file, "utf8"), /in a file/);
    assert.deepEqual(session.store.list(), []);
  });
});

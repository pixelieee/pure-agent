// Gemini through Google's Chat Completions endpoint, against a local stub that answers in the shapes recorded from it:
// calls without an index, a thought signature on the first call of a step, errors inside an array. No network.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { AnthropicProvider, ChatProvider, estimateTokens } from "@pure-agent/ai";
import { Agent, LocalExecutor, fromJSONL, toJSONL } from "@pure-agent/core";
import { stubServer } from "../../../test/helpers.mjs";

const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-gemini-")));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
fs.writeFileSync(path.join(dir, "a.txt"), "alpha\n");
fs.writeFileSync(path.join(dir, "b.txt"), "beta\n");
const exec = new LocalExecutor(dir);

const chunk = (choice) => ({
  choices: [{ index: 0, ...choice }],
  created: 1790000000,
  id: "resp-1",
  model: "gemini-3.8-flash",
  object: "chat.completion.chunk",
  usage: { completion_tokens: 16, prompt_tokens: 74, total_tokens: 132 },
});
const extra = { google: { thought_signature: "c2lnbmF0dXJl+/==", later_field: [1] } };
const call = (id, file, more = {}) =>
  chunk({
    delta: {
      role: "assistant",
      tool_calls: [{ ...more, function: { arguments: JSON.stringify({ path: file }), name: "read" }, id, type: "function" }],
    },
  });
const end = [chunk({ delta: { role: "assistant" }, finish_reason: "stop" }), "[DONE]"];
const twoCalls = [call("call_1", "a.txt", { extra_content: extra }), call("call_2", "b.txt"), ...end];
const answer = (text) => [chunk({ delta: { content: text, role: "assistant" } }), ...end];
/** An error as this endpoint sends it. */
const refusal = (message) => ({ status: 400, body: [{ error: { code: 400, message, status: "INVALID_ARGUMENT" } }] });

const provider = (url, o = {}) => new ChatProvider({ name: "gemini", baseURL: url, apiKey: "test-key", retryBaseMs: 1, ...o });
/** `extra_content` of each call that a request sends back. */
const sent = (r) => r.body.messages.flatMap((m) => (m.tool_calls ?? []).map((c) => c.extra_content));

/** An agent that has read two files and answered, and its server. */
async function afterTwoCalls(run) {
  const stub = await stubServer((r) => ({ sse: r.body.messages.some((m) => m.role === "tool") ? answer("done") : twoCalls }));
  try {
    const agent = new Agent({ provider: provider(stub.url), executor: exec, model: "gemini-3.8-flash" });
    assert.equal((await agent.run("read both")).result, "done");
    await run(agent, stub);
  } finally {
    await stub.close();
  }
}

describe("Gemini over Chat Completions", () => {
  test("a call's extra_content goes back unchanged, on that call only", () =>
    afterTwoCalls(async (_, stub) => {
      assert.deepEqual(sent(stub.requests[1]), [extra, undefined]);
    }));

  test("it is in the log, and goes back after the session is read again", () =>
    afterTwoCalls(async (agent, stub) => {
      const log = fromJSONL(toJSONL(agent.log));
      await new Agent({ provider: provider(stub.url), executor: exec, model: "gemini-3.8-flash", log }).run("and now?");
      assert.deepEqual(sent(stub.requests.at(-1)), [extra, undefined]);
    }));

  test("another host is sent the call without it, and the first one gets it again", () =>
    afterTwoCalls(async (agent, stub) => {
      const other = await stubServer(() => ({ sse: answer("done") }));
      try {
        const log = fromJSONL(toJSONL(agent.log));
        assert.doesNotMatch(toJSONL(log), /127\.0\.0\.1/);
        for (const { url } of [other, stub]) await new Agent({ provider: provider(url), executor: exec, model: "m", log }).run("and now?");
        assert.deepEqual(sent(other.requests[0]), [undefined, undefined]);
        assert.deepEqual(sent(stub.requests.at(-1)), [extra, undefined]);
      } finally {
        await other.close();
      }
    }));

  test("the estimate of the context counts it", () => {
    const call = { type: "tool_use", id: "1", name: "read", input: {} };
    assert.equal(estimateTokens([{ ...call, signature: "x".repeat(4000) }]) - estimateTokens([call]), 1000);
  });

  test("only this API gets it: Anthropic is sent the call without the signature", () =>
    afterTwoCalls(async (agent) => {
      const messages = agent.history;
      assert.match(JSON.stringify(messages), /pure:chat:/);
      let body;
      const client = { beta: { messages: { stream: (b) => ((body = b), assert.fail("sent")) } } };
      const request = { model: "claude", system: "", messages, tools: [], maxTokens: 10, effort: "high", showThinking: false };
      await assert.rejects(new AnthropicProvider({ client }).sample(request, { signal: new AbortController().signal, emit() {} }));
      assert.doesNotMatch(JSON.stringify(body.messages), /signature/);
      assert.equal(body.messages.flatMap((m) => m.content).filter((b) => b.type === "tool_use").length, 2);
    }));

  for (const [what, huge] of [
    ["large", { google: { thought_signature: "x".repeat(300_000) } }],
    ["deep", JSON.parse(`${"[".repeat(100)}${"]".repeat(100)}`)],
  ])
    test(`one that is too ${what} is left out`, async () => {
      const stub = await stubServer((_, n) => ({ sse: n === 1 ? [call("call_1", "a.txt", { extra_content: huge }), ...end] : answer("done") }));
      try {
        const agent = new Agent({ provider: provider(stub.url), executor: exec, model: "gemini-3.8-flash" });
        await agent.run("read it");
        assert.deepEqual(sent(stub.requests[1]), [undefined]);
        assert.ok(toJSONL(agent.log).length < 100_000);
      } finally {
        await stub.close();
      }
    });

  test("a host that refuses the field is asked again without it", async () => {
    const stub = await stubServer((r) => {
      if (sent(r).some(Boolean)) return { status: 400, body: { error: { message: "Unknown field: messages[2].tool_calls[0].extra_content" } } };
      return { sse: r.body.messages.some((m) => m.role === "tool") ? answer("done") : twoCalls };
    });
    try {
      const p = provider(stub.url);
      const ask = (model) => new Agent({ provider: p, executor: exec, model }).run("read both");
      assert.equal((await ask("other")).result, "done");
      assert.equal(stub.requests.length, 3);
      await ask("other");
      assert.equal(stub.requests.length, 5, "it is not sent to that model again");
      await ask("third");
      assert.equal(stub.requests.length, 8, "but to another one of the host");
    } finally {
      await stub.close();
    }
  });

  test("a refusal that does not name the field: tried once without it", async () => {
    const vague = { status: 422, body: { error: { message: "Input should be a valid message" } } };
    let strict = true;
    const stub = await stubServer((r) => {
      if (sent(r).some(Boolean) || !strict) return vague;
      return { sse: r.body.messages.some((m) => m.role === "tool") ? answer("done") : twoCalls };
    });
    try {
      const p = provider(stub.url);
      const agent = new Agent({ provider: p, executor: exec, model: "other" });
      assert.equal((await agent.run("read both")).result, "done");
      assert.equal(stub.requests.length, 3);
      await agent.run("and now?");
      assert.equal(stub.requests.length, 4, "that model gets it no more");
      // It is refused without the field as well: the first error is the one to show.
      strict = false;
      await assert.rejects(new Agent({ provider: p, executor: exec, model: "third", log: agent.log }).run("x"), /422 Input should be/);
      assert.equal(stub.requests.length, 6);
      assert.deepEqual(
        [sent(stub.requests[4]), sent(stub.requests[5])],
        [
          [extra, undefined],
          [undefined, undefined],
        ],
      );
    } finally {
      await stub.close();
    }
  });

  test("the retry without the field: a conversation that is too long is said, and a signature that is missed comes back", async () => {
    const vague = refusal("Input should be a valid message");
    let refuse = () => undefined;
    const stub = await stubServer((r, n) => refuse(r) ?? { sse: n === 1 ? twoCalls : answer("done") });
    try {
      const p = provider(stub.url);
      const first = new Agent({ provider: p, executor: exec, model: "m" });
      await first.run("read both");
      const next = () => new Agent({ provider: p, executor: exec, model: "m", log: first.log, compaction: false }).run("and now?");
      const has = (r) => sent(r).some(Boolean);
      refuse = (r) => (has(r) ? vague : refusal("This model's maximum context length is 1000 tokens"));
      await assert.rejects(next(), { name: "ContextOverflowError" });
      // One vague refusal takes the field from the model; the host asks for it later.
      refuse = (r) => (has(r) ? vague : undefined);
      assert.equal((await next()).result, "done");
      refuse = (r) => (has(r) ? undefined : refusal("Function call is missing a thought_signature in functionCall parts."));
      const before = stub.requests.length;
      assert.equal((await next()).result, "done");
      assert.deepEqual(stub.requests.slice(before).map(has), [false, true]);
      refuse = () => refusal("Function call is missing a thought_signature in functionCall parts.");
      await assert.rejects(next(), /missing a thought_signature/);
    } finally {
      await stub.close();
    }
  });

  test("a refused effort level is left out for that model and level only", async () => {
    for (const message of [
      "Thinking level XHIGH is not supported for this model. Please retry with other thinking level",
      "Invalid reasoning_effort: xhigh. Valid values are: high, low, medium, none",
      "unknown field `reasoning_effort`, expected one of `model`, `messages`, `max_tokens`, `stream`",
    ]) {
      const stub = await stubServer((r) => (r.body.reasoning_effort === "xhigh" ? refusal(message) : { sse: answer("fine") }));
      try {
        const p = provider(stub.url);
        const ask = (effort) => new Agent({ provider: p, executor: exec, model: "gemini-4-carbon", tools: [], effort }).run("x");
        for (const effort of ["xhigh", "xhigh", "high"]) assert.equal((await ask(effort)).result, "fine");
        assert.deepEqual(
          stub.requests.map((r) => r.body.reasoning_effort),
          ["xhigh", undefined, undefined, "high"],
        );
      } finally {
        await stub.close();
      }
    }
  });

  test("requests that are refused at the same time are all sent again", async () => {
    let refuse;
    const allThere = new Promise((ok) => (refuse = ok));
    let waiting = 0;
    const stub = await stubServer(async (r) => {
      if (!r.body.reasoning_effort) return { sse: answer("fine") };
      if (++waiting === 3) refuse();
      await allThere;
      return refusal("Invalid reasoning_effort");
    });
    try {
      const p = provider(stub.url);
      const ask = () => new Agent({ provider: p, executor: exec, model: "m", tools: [], effort: "high" }).run("x");
      assert.deepEqual(
        (await Promise.all([ask(), ask(), ask()])).map((r) => r.result),
        ["fine", "fine", "fine"],
      );
    } finally {
      await stub.close();
    }
  });

  test("a refusal about max_tokens is not one of the effort", async () => {
    const stub = await stubServer(() => refusal("max_tokens must be greater than the thinking budget"));
    try {
      await assert.rejects(new Agent({ provider: provider(stub.url), executor: exec, model: "m", tools: [] }).run("x"), /max_tokens must/);
      assert.equal(stub.requests.length, 1);
    } finally {
      await stub.close();
    }
  });

  test("an error inside an array shows its message", async () => {
    const stub = await stubServer(() => refusal("Function call is missing a thought_signature in functionCall parts."));
    try {
      await assert.rejects(new Agent({ provider: provider(stub.url), executor: exec, model: "gemini-3.8-flash", tools: [] }).run("x"), {
        message: "gemini: 400 Function call is missing a thought_signature in functionCall parts.",
      });
    } finally {
      await stub.close();
    }
  });

  test("model ids lose models/ on Google's host, and there only", async (t) => {
    const stub = await stubServer(() => ({ body: { object: "list", data: [{ id: "models/gemini-3.8-flash", object: "model" }] } }));
    try {
      const { port } = new URL(stub.url);
      const request = http.request;
      t.mock.method(http, "request", (url, ...rest) => request(new URL(url.pathname, `http://127.0.0.1:${port}`), ...rest));
      const google = provider("http://generativelanguage.googleapis.com/v1beta/openai");
      const ids = async (p) => (await p.listModels()).map((m) => m.id);
      assert.deepEqual(await ids(google), ["gemini-3.8-flash"]);
      assert.deepEqual(await ids(provider(stub.url)), ["models/gemini-3.8-flash"]);
      const model = (p) => p.body({ model: "models/gemini-3.8-flash", system: "", messages: [], tools: [], maxTokens: 1, effort: "high" }).model;
      assert.equal(model(google), "gemini-3.8-flash");
      assert.equal(model(provider(stub.url)), "models/gemini-3.8-flash");
    } finally {
      await stub.close();
    }
  });
});

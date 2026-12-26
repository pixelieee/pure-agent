// The Chat Completions provider against a local stub that replays shapes recorded from an OpenAI-compatible host
// (docs: PROVIDERS notes in the PR). No network.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { ChatProvider, ProviderError } from "@pure-agent/ai";
import { Agent, LocalExecutor, fold } from "@pure-agent/core";
import { fakeClient, stubServer, text } from "../../../test/helpers.mjs";

const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-chat-")));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
fs.writeFileSync(path.join(dir, "a.txt"), "alpha\n");
fs.writeFileSync(path.join(dir, "b.txt"), "beta\n");
const exec = new LocalExecutor(dir);

// Chunks as such a host sends them: no `event:` lines, `reasoning_content`, usage on the last choice and again alone.
const base = { id: "0217969", object: "chat.completion.chunk", created: 1796909476, model: "deepseek-v4-flash-ga-260731", service_tier: "default" };
const delta = (d, extra = {}) => ({ ...base, choices: [{ delta: { content: "", role: "assistant", ...d }, index: 0 }], usage: null, ...extra });
const usage = {
  completion_tokens: 62,
  prompt_tokens: 360,
  total_tokens: 422,
  prompt_tokens_details: { cached_tokens: 256 },
  completion_tokens_details: { reasoning_tokens: 17 },
};
const finish = (reason) => [
  { ...base, choices: [{ delta: { content: "", role: "assistant" }, finish_reason: reason, index: 0 }], usage },
  { ...base, choices: [], usage },
  "[DONE]",
];
/** A turn that calls read_file on `file` with the id kimi-k3 reuses every turn, its arguments split. */
const readCall = (file) => [
  delta({ reasoning_content: "I'll read" }),
  delta({ reasoning_content: ` ${file}.` }),
  delta({ tool_calls: [{ function: { arguments: "", name: "read" }, id: "read_file_0", index: 0, type: "function" }] }),
  delta({ tool_calls: [{ function: { arguments: '{"path": "' }, index: 0 }] }),
  delta({ tool_calls: [{ function: { arguments: `${file}"}` }, index: 0 }] }),
  ...finish("tool_calls"),
];
const answer = (t) => [delta({ content: t.slice(0, 3) }), delta({ content: t.slice(3) }), ...finish("stop")];

const provider = (url, o = {}) => new ChatProvider({ name: "compat", baseURL: url, apiKey: "test-key", retryBaseMs: 1, ...o });

describe("chat provider", () => {
  test("runs a tool loop; reused provider ids can't cross-wire results", async () => {
    const stub = await stubServer((_, n) => ({ sse: n === 1 ? readCall("a.txt") : n === 2 ? readCall("b.txt") : answer("Both read.") }));
    try {
      const agent = new Agent({ provider: provider(stub.url), executor: exec, system: "S", effort: "max" });
      const events = [];
      const r = await agent.run("read a.txt then b.txt", { onEvent: (e) => events.push(e.event) });
      assert.equal(r.stopReason, "end_turn");
      assert.equal(r.result, "Both read.");
      assert.equal(r.turns, 3);
      // Each turn's call got its own id, and each result went to the call that asked for it.
      const results = events.filter((e) => e.type === "tool_result");
      assert.deepEqual(
        results.map((e) => e.id),
        ["call_1_0", "call_2_0"],
      );
      assert.match(results[0].output, /alpha/);
      assert.match(results[1].output, /beta/);
      const third = stub.requests[2].body.messages;
      const tools = third.filter((m) => m.role === "tool");
      assert.deepEqual(
        tools.map((m) => m.tool_call_id),
        ["call_1_0", "call_2_0"],
      );
      assert.match(tools[0].content, /alpha/);
      assert.match(tools[1].content, /beta/);
      assert.deepEqual(
        third.filter((m) => m.tool_calls).map((m) => m.tool_calls[0].id),
        ["call_1_0", "call_2_0"],
      );
      // Thinking streamed as events and was logged with this protocol's marker.
      assert.equal(
        events
          .filter((e) => e.type === "thinking")
          .map((e) => e.delta)
          .join(""),
        "I'll read a.txt.I'll read b.txt.",
      );
      assert.equal(
        events
          .filter((e) => e.type === "text")
          .map((e) => e.delta)
          .join(""),
        "Both read.",
      );
      assert.deepEqual(agent.history[1].content[0], { type: "thinking", thinking: "I'll read a.txt.", signature: "pure:chat" });
    } finally {
      await stub.close();
    }
  });

  test("calls are told apart by id as well as index; an error chunk is an error, not an empty answer", async () => {
    // Two calls that both stream at index 0, each with its own id.
    const twoAtZero = [
      delta({ tool_calls: [{ function: { arguments: "", name: "read" }, id: "c1", index: 0, type: "function" }] }),
      delta({ tool_calls: [{ function: { arguments: '{"path":"a.txt"}' }, index: 0 }] }),
      delta({ tool_calls: [{ function: { arguments: "", name: "read" }, id: "c2", index: 0, type: "function" }] }),
      delta({ tool_calls: [{ function: { arguments: '{"path":"b.txt"}' }, index: 0 }] }),
      ...finish("tool_calls"),
    ];
    const errorChunk = [delta({ content: "Par" }), { error: { message: "upstream model overloaded", code: "ServiceUnavailable" } }];
    const stub = await stubServer((_, n) => ({ sse: n === 1 ? twoAtZero : n === 2 ? answer("Both read.") : errorChunk }));
    try {
      const agent = new Agent({ provider: provider(stub.url), executor: exec });
      await agent.run("read both");
      const sent = stub.requests[1].body.messages;
      const asked = sent.find((m) => m.tool_calls).tool_calls.map((c) => [c.id, JSON.parse(c.function.arguments).path]);
      assert.deepEqual(asked, [
        ["call_1_0", "a.txt"],
        ["call_1_1", "b.txt"],
      ]);
      const result = (id) => sent.find((m) => m.role === "tool" && m.tool_call_id === id).content;
      assert.match(result("call_1_0"), /alpha/);
      assert.match(result("call_1_1"), /beta/);
      await assert.rejects(
        new Agent({ provider: provider(stub.url), executor: exec, tools: [] }).run("x"),
        (err) => err instanceof ProviderError && err.message === "compat: upstream model overloaded" && err.code === "ServiceUnavailable",
      );
    } finally {
      await stub.close();
    }
  });

  test("arguments that are not valid JSON are answered with that", async () => {
    const broken = '{"path":"a.txt"';
    const call = delta({ tool_calls: [{ function: { arguments: broken, name: "read" }, id: "c1", index: 0, type: "function" }] });
    const stub = await stubServer((_, n) => ({ sse: n === 1 ? [call, ...finish("tool_calls")] : answer("Sorry.") }));
    try {
      await new Agent({ provider: provider(stub.url), executor: exec }).run("read it");
      const { content } = stub.requests[1].body.messages.find((m) => m.role === "tool");
      assert.match(content, /^Invalid input: the arguments are not valid JSON \(.+\)\. Send the call again\.$/);
    } finally {
      await stub.close();
    }
  });

  test("request shape: system, tools, effort, max tokens, auth; reasoning goes back", async () => {
    const stub = await stubServer((_, n) => ({ sse: n === 1 ? readCall("a.txt") : answer("done") }));
    try {
      const log = [
        { type: "user", content: "earlier" },
        {
          type: "model_response",
          message: {
            role: "assistant",
            content: [{ type: "thinking", thinking: "old", signature: "pure:chat" }, text("ok")],
            stop_reason: "end_turn",
            usage: {},
          },
        },
      ];
      await new Agent({ provider: provider(stub.url), executor: exec, system: "SYS", effort: "low", maxTokens: 999, log }).run("now");
      const [first, second] = stub.requests.map((r) => r.body);
      assert.equal(stub.requests[0].url, "/v1/chat/completions");
      assert.equal(stub.requests[0].headers.authorization, "Bearer test-key");
      assert.deepEqual(first.messages.slice(0, 3), [
        { role: "system", content: "SYS" },
        { role: "user", content: "earlier" },
        { role: "assistant", content: "ok", reasoning_content: "old" },
      ]);
      assert.equal(first.reasoning_effort, "low");
      assert.equal(first.max_tokens, 999);
      assert.deepEqual(first.stream_options, { include_usage: true });
      const readTool = first.tools.find((t) => t.function.name === "read");
      assert.equal(readTool.type, "function");
      assert.equal(readTool.function.parameters.type, "object");
      assert.ok(readTool.function.parameters.required.includes("path"));
      const asst = second.messages.at(-2);
      assert.equal(asst.reasoning_content, "I'll read a.txt.");
      assert.equal(asst.content, null);
      assert.deepEqual(asst.tool_calls[0], { id: "call_2_0", type: "function", function: { name: "read", arguments: '{"path":"a.txt"}' } });
    } finally {
      await stub.close();
    }
  });

  test("usage sent twice counts once; cached tokens are split out", async () => {
    const stub = await stubServer(() => ({ sse: answer("hi there") }));
    try {
      const r = await new Agent({ provider: provider(stub.url), executor: exec, tools: [] }).run("hi");
      assert.deepEqual(r.usage, { inputTokens: 104, outputTokens: 62, cacheReadTokens: 256, cacheWriteTokens: 0 });
    } finally {
      await stub.close();
    }
  });

  test("retries a 503 and says so; a long retry-after is not waited for", async () => {
    const stub = await stubServer((_, n) =>
      n === 1 ? { status: 503, body: { error: { message: "busy" } }, headers: { "retry-after": "0" } } : { sse: answer("ok") },
    );
    try {
      const events = [];
      const r = await new Agent({ provider: provider(stub.url), executor: exec, tools: [] }).run("x", { onEvent: (e) => events.push(e.event) });
      assert.equal(r.result, "ok");
      assert.deepEqual(
        events.filter((e) => e.type === "retry").map((e) => e.reason),
        ["retrying (2/11) after 503 busy"],
      );
    } finally {
      await stub.close();
    }
    const slow = await stubServer(() => ({ status: 429, body: { error: { message: "slow down" } }, headers: { "retry-after": "3600" } }));
    try {
      await assert.rejects(
        new Agent({ provider: provider(slow.url), executor: exec, tools: [] }).run("x"),
        (e) => e instanceof ProviderError && e.status === 429,
      );
      assert.equal(slow.requests.length, 1);
    } finally {
      await slow.close();
    }
  });

  test("a stream that breaks off or stalls sends the turn again, and says so (#181)", async () => {
    const run = async (first, o = {}) => {
      const stub = await stubServer((_, n) => (n === 1 ? first : { sse: answer("ok") }));
      try {
        const events = [];
        const agent = new Agent({ provider: provider(stub.url, o), executor: exec, tools: [] });
        const r = await agent.run("x", { onEvent: (e) => events.push(e.event) });
        assert.equal(r.result, "ok");
        assert.equal(stub.requests.length, 2);
        assert.deepEqual(
          agent.log.map((e) => e.type),
          ["user", "retry", "model_response", "done"],
        );
        return events.filter((e) => e.type === "retry").map((e) => e.reason);
      } finally {
        await stub.close();
      }
    };
    assert.match((await run({ sse: [delta({ content: "partial" })], cut: true })).join("\n"), /^compat: the stream broke off \([a-z]+\)$/);
    assert.deepEqual(await run({ hang: true }, { idleTimeoutMs: 100 }), ["compat: the stream stalled (nothing for 0 s)"]);
    assert.deepEqual(await run({ sse: [delta({ content: "partial" })] }), ["compat: the stream ended before the response was complete"]);
  });

  test("a run outlasts a stream that breaks off several times in a row, and the log says when", async () => {
    const stub = await stubServer((_, n) => (n <= 3 ? { sse: [delta({ content: "partial" })], cut: true } : { sse: answer("ok") }));
    try {
      const agent = new Agent({ provider: provider(stub.url), executor: exec, tools: [] });
      const r = await agent.run("x");
      assert.equal(r.result, "ok");
      assert.equal(r.turns, 1);
      assert.equal(stub.requests.length, 4);
      assert.deepEqual(
        agent.log.map((e) => e.type),
        ["user", "retry", "retry", "retry", "model_response", "done"],
      );
      const at = agent.log.filter((e) => e.type === "retry").map((e) => e.time);
      assert.ok(at[2] - at[0] >= 700, `it waited ${at[2] - at[0]} ms between the first retry and the third`);
    } finally {
      await stub.close();
    }
  });

  test("an interrupt ends the wait before a retry", async () => {
    const stub = await stubServer(() => ({ sse: [delta({ content: "partial" })], cut: true }));
    try {
      const ctrl = new AbortController();
      let retries = 0;
      const agent = new Agent({ provider: provider(stub.url), executor: exec, tools: [] });
      const r = await agent.run("x", {
        signal: ctrl.signal,
        onEvent: (e) => {
          if (e.event.type === "retry" && ++retries === 2) ctrl.abort();
        },
      });
      assert.equal(r.stopReason, "interrupted");
      assert.equal(stub.requests.length, 2);
    } finally {
      await stub.close();
    }
  });

  test("a stream that keeps stalling is sent twice more, then the run fails", async () => {
    const stub = await stubServer(() => ({ hang: true }));
    try {
      const events = [];
      const agent = new Agent({ provider: provider(stub.url, { idleTimeoutMs: 100 }), executor: exec, tools: [] });
      await assert.rejects(agent.run("x", { onEvent: (e) => events.push(e.event) }), /compat: the stream stalled/);
      assert.equal(stub.requests.length, 3);
      assert.equal(events.filter((e) => e.type === "retry").length, 2);
      // The log says what happened, and when: two retries, then the failure in place of done.
      assert.deepEqual(
        agent.log.map((e) => e.type),
        ["user", "retry", "retry", "failure"],
      );
      const failure = agent.log.at(-1);
      assert.match(failure.message, /^compat: the stream stalled/);
      assert.equal(failure.retryable, true);
      assert.ok(agent.log.slice(1).every((e) => Math.abs(Date.now() - e.time) < 60_000));
      // None of it reaches the model.
      assert.deepEqual(fold(agent.log), [{ role: "user", content: "x" }]);
    } finally {
      await stub.close();
    }
  });

  test("does not retry if the socket breaks after finish_reason already completed the answer", async () => {
    const stub = await stubServer(() => ({
      sse: [
        delta({ content: "done" }),
        { ...base, choices: [{ delta: { content: "", role: "assistant" }, finish_reason: "stop", index: 0 }], usage },
      ],
      cut: true,
    }));
    try {
      const events = [];
      const r = await new Agent({ provider: provider(stub.url), executor: exec, tools: [] }).run("x", { onEvent: (e) => events.push(e.event) });
      assert.equal(r.stopReason, "end_turn");
      assert.equal(r.result, "done");
      assert.equal(stub.requests.length, 1);
      assert.equal(events.filter((e) => e.type === "retry").length, 0);
    } finally {
      await stub.close();
    }
  });

  test("every request starts with the one before it, also after a new prompt, so the host's prompt cache holds", async () => {
    const stub = await stubServer((_, n) => ({ sse: n % 2 ? readCall("a.txt") : [delta({ reasoning_content: "Read it." }), ...answer("done")] }));
    try {
      const agent = new Agent({ provider: provider(stub.url), executor: exec });
      await agent.run("one");
      await agent.run("two");
      const sent = stub.requests.map((r) => r.body.messages);
      assert.equal(sent.length, 4);
      for (let i = 1; i < sent.length; i++) assert.deepEqual(sent[i].slice(0, sent[i - 1].length), sent[i - 1]);
    } finally {
      await stub.close();
    }
  });

  test("a host that refuses the reasoning of earlier turns is asked again without it, and gets that of the turn only", async () => {
    const refusal = { status: 400, body: { error: { message: "reasoning_content is not supported in input messages" } } };
    const thought = (r) => r.body.messages.filter((m) => m.role === "assistant").map((m) => "reasoning_content" in m);
    const stub = await stubServer((r) => {
      if (thought(r)[0]) return refusal;
      return { sse: [delta({ reasoning_content: "Hm." }), ...answer("done")] };
    });
    try {
      const agent = new Agent({ provider: provider(stub.url), executor: exec, tools: [] });
      for (const prompt of ["one", "two", "three"]) await agent.run(prompt);
      assert.deepEqual(stub.requests.map(thought), [[], [true], [false], [false, false]]);
    } finally {
      await stub.close();
    }
    const strict = await stubServer(() => ({ status: 400, body: { error: { message: "The reasoning_content must be passed back to the API" } } }));
    try {
      await assert.rejects(new Agent({ provider: provider(strict.url), executor: exec, tools: [] }).run("x"), /passed back/);
      assert.equal(strict.requests.length, 1);
    } finally {
      await strict.close();
    }
  });

  test("a host that rejects reasoning_effort is asked again without it", async () => {
    const stub = await stubServer((r) =>
      r.body.reasoning_effort
        ? { status: 400, body: { error: { message: "Unrecognized request argument supplied: reasoning_effort" } } }
        : { sse: answer("fine") },
    );
    try {
      const p = provider(stub.url);
      const agent = new Agent({ provider: p, executor: exec, tools: [] });
      assert.equal((await agent.run("x")).result, "fine");
      await agent.run("y");
      assert.deepEqual(
        stub.requests.map((r) => "reasoning_effort" in r.body),
        [true, false, false],
      );
    } finally {
      await stub.close();
    }
  });

  test("lists models with family, context window and effort levels", async () => {
    const stub = await stubServer(() => ({
      body: {
        object: "list",
        data: [
          {
            id: "deepseek-v4-pro",
            object: "model",
            owned_by: "APIG_Gateway",
            name: "DeepSeek V4 Pro",
            context_window: 1048576,
            max_output_tokens: 393216,
            effort: { supported_levels: ["low", "high", "max"], default_level: "high" },
            supported_protocols: ["chat", "response", "anthropic"],
          },
          { id: "openrouter/glm-5.4", object: "model", context_window: 1048576 },
          { id: "local-model", object: "model" },
        ],
      },
    }));
    try {
      const models = await provider(stub.url).listModels();
      assert.equal(stub.requests[0].url, "/v1/models");
      assert.deepEqual(models, [
        {
          id: "deepseek-v4-pro",
          provider: "compat",
          family: "deepseek",
          name: "DeepSeek V4 Pro",
          contextWindow: 1048576,
          maxOutputTokens: 393216,
          efforts: ["low", "high", "max"],
        },
        { id: "openrouter/glm-5.4", provider: "compat", family: "glm", contextWindow: 1048576 },
        { id: "local-model", provider: "compat", family: "local" },
      ]);
    } finally {
      await stub.close();
    }
  });

  test("one lasting failure: the provider's retries and the loop's are one limit", async () => {
    // The first two took 44 and 12 requests when the loop started the provider's retries over.
    for (const [requests, message, answer, o] of [
      [11, /cannot connect \(ECONNRESET\)/, (req) => req.socket.resetAndDestroy(), {}],
      [3, /no answer/, () => {}, { idleTimeoutMs: 50 }],
      [11, /503 busy/, (_, res) => res.writeHead(503).end("busy"), {}],
    ]) {
      let n = 0;
      const server = http.createServer((req, res) => (n++, answer(req, res)));
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      try {
        const url = `http://127.0.0.1:${server.address().port}/v1`;
        const agent = new Agent({ provider: provider(url, o), executor: exec, tools: [] });
        await assert.rejects(agent.run("hi"), message);
        assert.equal(n, requests, String(message));
        assert.equal(agent.log.filter((e) => e.type === "retry").length, requests - 1);
      } finally {
        server.closeAllConnections();
        server.close();
      }
    }
  });

  test("Anthropic is never sent another provider's thinking", async () => {
    const stub = await stubServer(() => ({ sse: [delta({ reasoning_content: "hmm" }), ...answer("chat answer")] }));
    try {
      const first = new Agent({ provider: provider(stub.url), executor: exec, tools: [] });
      await first.run("hi");
      const client = fakeClient(() => ({ content: [text("claude answer")] }));
      await new Agent({ client, executor: exec, tools: [], log: first.log }).run("again");
      const sent = client.requests[0].messages[1];
      assert.deepEqual(sent, { role: "assistant", content: [{ type: "text", text: "chat answer", citations: null }] });
    } finally {
      await stub.close();
    }
  });
});

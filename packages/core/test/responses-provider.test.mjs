// The OpenAI Responses provider against a local stub that replays event shapes recorded from api.openai.com.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fitEffort, ResponsesProvider, toResponsesInput } from "@pure-agent/ai";
import { Agent, LocalExecutor } from "@pure-agent/core";
import { stubServer } from "../../../test/helpers.mjs";

const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-responses-")));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
fs.writeFileSync(path.join(dir, "a.txt"), "alpha\n");
const exec = new LocalExecutor(dir);

let seq = 0;
const ev = (type, fields) => ({ type, sequence_number: seq++, ...fields });
const usage = {
  input_tokens: 1000,
  input_tokens_details: { cached_tokens: 200, cache_write_tokens: 0 },
  output_tokens: 50,
  output_tokens_details: { reasoning_tokens: 40 },
  total_tokens: 1050,
};
const created = ev("response.created", { response: { id: "resp_1", object: "response", status: "in_progress", model: "gpt-6.2-sol", output: [] } });
const completed = (output, extra = {}) =>
  ev("response.completed", { response: { id: "resp_1", object: "response", status: "completed", model: "gpt-6.2-sol", output, usage, ...extra } });
const reasoning = { type: "reasoning", id: "rs_1", summary: [], content: [], encrypted_content: "gAAAAENC1" };
const call = { type: "function_call", id: "fc_1", call_id: "call_3e67", name: "read", arguments: '{"path":"a.txt"}', status: "completed" };
const toolTurn = [
  created,
  ev("response.output_item.added", { output_index: 0, item: { ...reasoning, encrypted_content: "gAAAApartial" } }),
  ev("response.reasoning_summary_text.delta", { item_id: "rs_1", output_index: 0, summary_index: 0, delta: "Need the file." }),
  ev("response.output_item.done", { output_index: 0, item: reasoning }),
  ev("response.output_item.added", { output_index: 1, item: { ...call, arguments: "", status: "in_progress" } }),
  ev("response.function_call_arguments.delta", { item_id: "fc_1", output_index: 1, delta: '{"', obfuscation: "x" }),
  ev("response.function_call_arguments.delta", { item_id: "fc_1", output_index: 1, delta: 'path":"a.txt"}', obfuscation: "y" }),
  ev("response.function_call_arguments.done", { item_id: "fc_1", output_index: 1, arguments: '{"path":"a.txt"}' }),
  ev("response.output_item.done", { output_index: 1, item: call }),
  completed([reasoning, call]),
];
const msg = (t) => ({
  type: "message",
  id: "msg_1",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text: t, annotations: [] }],
  phase: "final_answer",
});
const textTurn = (t, done = completed([msg(t)])) => [
  created,
  ev("response.output_item.added", { output_index: 0, item: { ...msg(""), content: [], status: "in_progress" } }),
  ev("response.content_part.added", { item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } }),
  ev("response.output_text.delta", { item_id: "msg_1", output_index: 0, content_index: 0, delta: t.slice(0, 2), obfuscation: "z" }),
  ev("response.output_text.delta", { item_id: "msg_1", output_index: 0, content_index: 0, delta: t.slice(2) }),
  ev("response.output_text.done", { item_id: "msg_1", output_index: 0, content_index: 0, text: t }),
  ev("response.output_item.done", { output_index: 0, item: msg(t) }),
  done,
];
const provider = (url) => new ResponsesProvider({ baseURL: url, apiKey: "test-key", retryBaseMs: 1 });

describe("responses provider", () => {
  test("tool loop: stateless input with encrypted reasoning, function calls and outputs", async () => {
    const stub = await stubServer((_, n) => ({ sse: n === 1 ? toolTurn : textTurn("It says alpha.") }));
    try {
      const events = [];
      const agent = new Agent({ provider: provider(stub.url), executor: exec, system: "SYS", effort: "xhigh", maxTokens: 5000 });
      const r = await agent.run("read a.txt", { onEvent: (e) => events.push(e.event) });
      assert.equal(r.result, "It says alpha.");
      assert.equal(r.turns, 2);
      const [first, second] = stub.requests.map((q) => q.body);
      assert.equal(stub.requests[0].url, "/v1/responses");
      assert.equal(stub.requests[0].headers.authorization, "Bearer test-key");
      assert.equal(first.instructions, "SYS");
      assert.deepEqual(first.input, [{ role: "user", content: "read a.txt" }]);
      assert.deepEqual(first.reasoning, { effort: "xhigh", summary: "auto" });
      assert.deepEqual(first.include, ["reasoning.encrypted_content"]);
      assert.equal(first.store, false);
      assert.equal(first.max_output_tokens, 5000);
      const read = first.tools.find((t) => t.name === "read");
      assert.equal(read.type, "function");
      assert.equal(read.strict, false);
      assert.equal(read.parameters.type, "object");
      // Turn 2 replays turn 1: reasoning (encrypted, as finished), the call under pure's id, and its output.
      assert.deepEqual(second.input.slice(1, 3), [
        { type: "reasoning", summary: [{ type: "summary_text", text: "Need the file." }], encrypted_content: "gAAAAENC1" },
        { type: "function_call", call_id: "call_1_0", name: "read", arguments: '{"path":"a.txt"}' },
      ]);
      assert.equal(second.input[3].type, "function_call_output");
      assert.equal(second.input[3].call_id, "call_1_0");
      assert.match(second.input[3].output, /alpha/);
      assert.deepEqual(
        events.filter((e) => e.type === "thinking").map((e) => e.delta),
        ["", "Need the file."],
        "an empty delta first: reasoning started",
      );
      assert.equal(
        events
          .filter((e) => e.type === "text")
          .map((e) => e.delta)
          .join(""),
        "It says alpha.",
      );
    } finally {
      await stub.close();
    }
  });

  test("usage: cached input is split out", async () => {
    const stub = await stubServer(() => ({ sse: textTurn("hi") }));
    try {
      const r = await new Agent({ provider: provider(stub.url), executor: exec, tools: [] }).run("hi");
      assert.deepEqual(r.usage, { inputTokens: 800, outputTokens: 50, cacheReadTokens: 200, cacheWriteTokens: 0 });
    } finally {
      await stub.close();
    }
  });

  test("an effort the model doesn't take is replaced by the nearest it lists, once", async () => {
    const reject = {
      status: 400,
      body: {
        error: {
          code: "unsupported_value",
          message:
            "Unsupported value: 'max' is not supported with the 'my-reasoner' model. Supported values are: 'minimal', 'low', 'medium', and 'high'.",
          param: "reasoning.effort",
          type: "invalid_request_error",
        },
      },
    };
    const stub = await stubServer((q) => (q.body.reasoning.effort === "max" ? reject : { sse: textTurn("ok") }));
    try {
      const events = [];
      const agent = new Agent({ provider: provider(stub.url), executor: exec, tools: [], effort: "max", model: "my-reasoner" });
      await agent.run("x", { onEvent: (e) => events.push(e.event) });
      await agent.run("y");
      assert.deepEqual(
        stub.requests.map((q) => q.body.reasoning.effort),
        ["max", "high", "high"],
      );
      assert.deepEqual(
        events.filter((e) => e.type === "retry").map((e) => e.reason),
        ["retrying with effort high: my-reasoner doesn't take max"],
      );
    } finally {
      await stub.close();
    }
  });

  test("the chosen effort reaches reasoning.effort, fitted to the levels the model's family takes", async () => {
    const stub = await stubServer(() => ({ sse: textTurn("ok") }));
    try {
      const sent = [];
      for (const [model, effort] of [
        ["gpt-6.2-astra", "max"],
        ["gpt-6.2-astra", "minimal"],
        ["gpt-5.5", "max"],
        ["gpt-5.5", "medium"],
        ["gpt-5.1", "xhigh"],
        ["gpt-5", "minimal"],
        ["gpt-5.4-pro", "low"],
        ["o3", "max"],
        ["gpt-4.1", "high"],
      ]) {
        await new Agent({ provider: provider(stub.url), executor: exec, tools: [], effort, model }).run("x");
        sent.push(stub.requests.at(-1).body.reasoning?.effort ?? "none");
      }
      assert.deepEqual(sent, ["max", "low", "xhigh", "medium", "high", "minimal", "medium", "high", "none"]);
      assert.equal(stub.requests.length, 9, "no refusals to retry");
    } finally {
      await stub.close();
    }
  });

  test("fitEffort: the level itself, else the highest below, else the lowest", () => {
    assert.equal(fitEffort("xhigh", ["low", "medium", "high"]), "high");
    assert.equal(fitEffort("minimal", ["low", "high", "max"]), "low");
    assert.equal(fitEffort("medium", ["low", "high", "max"]), "low");
    assert.equal(fitEffort("max", undefined), "max");
    assert.equal(fitEffort("max", []), "max");
  });

  test("no reasoning setting for models that don't reason: known ones, or after the API refuses it once", async () => {
    const refuse = {
      status: 400,
      body: {
        error: {
          code: "unsupported_parameter",
          message: "Unsupported parameter: 'reasoning.effort' is not supported with this model.",
          param: "reasoning.effort",
          type: "invalid_request_error",
        },
      },
    };
    const stub = await stubServer((q) => (q.body.reasoning && q.body.model === "my-ft-model" ? refuse : { sse: textTurn("ok") }));
    try {
      const events = [];
      const p = provider(stub.url);
      await new Agent({ provider: p, executor: exec, tools: [], model: "gpt-4.1" }).run("x");
      const ft = new Agent({ provider: p, executor: exec, tools: [], model: "my-ft-model" });
      await ft.run("y", { onEvent: (e) => events.push(e.event) });
      await ft.run("z");
      assert.deepEqual(
        stub.requests.map((q) => [q.body.model, "reasoning" in q.body, "include" in q.body]),
        [
          ["gpt-4.1", false, false],
          ["my-ft-model", true, true],
          ["my-ft-model", false, false],
          ["my-ft-model", false, false],
        ],
      );
      assert.deepEqual(
        events.filter((e) => e.type === "retry").map((e) => e.reason),
        ["retrying without reasoning: my-ft-model doesn't take it"],
      );
      // Earlier encrypted reasoning isn't replayed to a model that doesn't reason.
      const thinking = {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "t", signature: 'pure:responses:["gAAAA1"]' },
          { type: "text", text: "a" },
        ],
      };
      const req = { messages: [{ role: "user", content: "q" }, thinking, { role: "user", content: "q2" }] };
      assert.equal(toResponsesInput(req).filter((i) => i.type === "reasoning").length, 1);
      assert.equal(toResponsesInput(req, false).filter((i) => i.type === "reasoning").length, 0);
    } finally {
      await stub.close();
    }
  });

  test("does not retry if the socket breaks after response.completed", async () => {
    const stub = await stubServer(() => ({ sse: textTurn("done"), cut: true }));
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

  test("an incomplete response stops at max_tokens; a failed one is an error", async () => {
    const incomplete = ev("response.incomplete", {
      response: { id: "resp_2", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [], usage },
    });
    const failed = ev("response.failed", {
      response: { id: "resp_3", status: "failed", error: { code: "invalid_prompt", message: "The prompt was refused." } },
    });
    const stub = await stubServer((_, n) => ({ sse: n === 1 ? textTurn("cut", incomplete) : [created, failed] }));
    try {
      const r = await new Agent({ provider: provider(stub.url), executor: exec, tools: [] }).run("x");
      assert.equal(r.stopReason, "max_tokens");
      await assert.rejects(new Agent({ provider: provider(stub.url), executor: exec, tools: [] }).run("y"), {
        message: "openai: The prompt was refused.",
        code: "invalid_prompt",
      });
      assert.equal(stub.requests.length, 2, "a failure that will not pass is not sent again");
    } finally {
      await stub.close();
    }
  });

  test("lists text models, newest first, grouped by generation, with known context windows and efforts", async () => {
    const stub = await stubServer(() => ({
      body: {
        object: "list",
        data: [
          { id: "gpt-5.5", object: "model", created: 1776816000, owned_by: "system" },
          { id: "gpt-6.2-astra", object: "model", created: 1793404800, owned_by: "system" },
          { id: "gpt-6.2-sol-healthcare", object: "model", created: 1793577600, owned_by: "system" },
          { id: "gpt-realtime-2", object: "model", created: 1790000000, owned_by: "system" },
          { id: "gpt-audio" },
          { id: "text-embedding-3-small" },
          { id: "qwen3" },
          { id: "tts-1-hd-1106", object: "model", created: 1699053533, owned_by: "system" },
          { id: "o3", object: "model", created: 1744761600, owned_by: "system" },
          { id: "gpt-4.1", object: "model", created: 1744316542, owned_by: "system" },
          { id: "gpt-5.4-mini", object: "model", created: 1773705600, owned_by: "system" },
          { id: "gpt-4o", object: "model", created: 1715367049, owned_by: "system" },
          { id: "codex-next", object: "model", created: 1700000000, owned_by: "system" },
        ],
      },
    }));
    try {
      assert.deepEqual(await provider(stub.url).listModels(), [
        {
          id: "gpt-6.2-astra",
          provider: "openai",
          family: "gpt-6.2",
          reasoning: true,
          contextWindow: 922000,
          efforts: ["low", "medium", "high", "xhigh", "max"],
          created: 1793404800,
        },
        {
          id: "gpt-5.5",
          provider: "openai",
          family: "gpt-5.5",
          reasoning: true,
          contextWindow: 922000,
          efforts: ["low", "medium", "high", "xhigh"],
          created: 1776816000,
        },
        {
          id: "gpt-5.4-mini",
          provider: "openai",
          family: "gpt-5.4",
          reasoning: true,
          contextWindow: 272000,
          efforts: ["low", "medium", "high", "xhigh"],
          created: 1773705600,
        },
        {
          id: "o3",
          provider: "openai",
          family: "o3",
          reasoning: true,
          contextWindow: 200000,
          efforts: ["low", "medium", "high"],
          created: 1744761600,
        },
        { id: "gpt-4.1", provider: "openai", family: "gpt-4.1", reasoning: false, contextWindow: 1047576, created: 1744316542 },
        { id: "gpt-4o", provider: "openai", family: "gpt-4", reasoning: false, contextWindow: 128000, created: 1715367049 },
        { id: "codex-next", provider: "openai", family: "codex", reasoning: true, created: 1700000000 },
      ]);
    } finally {
      await stub.close();
    }
  });

  test("lists a custom Responses endpoint's models by their own IDs, newest first", async (t) => {
    const data = [
      { id: "qwen3" },
      { id: "Qwen/Qwen3", created: 2 },
      { id: "2026-coder", created: 3 },
      { id: "deepseek-search", created: 1 },
      { id: "" },
      null,
      "qwen3",
      { id: 42 },
    ];
    const stub = await stubServer(() => ({ body: { data } }));
    t.after(() => stub.close());
    const local = new ResponsesProvider({ name: "local", baseURL: stub.url });
    assert.deepEqual(await local.listModels(), [
      { id: "2026-coder", provider: "local", family: "2026-coder", created: 3 },
      { id: "Qwen/Qwen3", provider: "local", family: "qwen", created: 2 },
      { id: "deepseek-search", provider: "local", family: "deepseek", created: 1 },
      { id: "qwen3", provider: "local", family: "qwen" },
    ]);
  });

  for (const model of [
    { id: "plain-local", family: "plain" },
    { id: "gpt-5-search-api", family: "gpt-5", contextWindow: 272000 },
  ]) {
    test(`lists ${model.id} without effort levels after it rejects reasoning on a custom provider`, async (t) => {
      const stub = await stubServer((q) => {
        if (q.method === "GET") return { body: { data: [{ id: model.id }, { id: "qwen3" }] } };
        if (q.body.reasoning) return { status: 400, body: { error: { message: "Unsupported parameter: 'reasoning.effort'" } } };
        return { sse: textTurn("ok") };
      });
      t.after(() => stub.close());
      const local = new ResponsesProvider({ name: "local", baseURL: stub.url });
      await new Agent({ provider: local, executor: exec, tools: [], model: model.id }).run("x");
      assert.deepEqual(
        stub.requests.map((q) => "reasoning" in q.body),
        [true, false],
      );
      assert.deepEqual(await local.listModels(), [
        { ...model, provider: "local", reasoning: false },
        { id: "qwen3", provider: "local", family: "qwen" },
      ]);
    });
  }
});

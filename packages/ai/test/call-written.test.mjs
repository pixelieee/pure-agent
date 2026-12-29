// A tool call is told of when it is written, while the reply goes on: the same with each API format. No network.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { AnthropicProvider, ChatProvider, ResponsesProvider } from "@pure-agent/ai";
import { stubServer } from "../../../test/helpers.mjs";

const req = { model: "m", system: "s", messages: [{ role: "user", content: "hi" }], tools: [], maxTokens: 100, effort: "high", showThinking: false };
const LIST = '{"steps":["look"]}';
const writing = (index, name, ...deltas) => deltas.map((delta) => ({ type: "call_writing", index, name, delta }));
const written = { type: "call_written", index: 0, name: "list", input: { steps: ["look"] } };

/** What a provider emits for a stream, and the message. */
async function sample(make, sse) {
  const stub = await stubServer(() => ({ sse }));
  const events = [];
  try {
    const message = await make(stub.url).sample(req, { signal: new AbortController().signal, emit: (e) => events.push(e) });
    return { events, calls: message.content.filter((b) => b.type === "tool_use").map((b) => b.name) };
  } finally {
    await stub.close();
  }
}

/** The arguments of each call, from its pieces. */
function joined(events) {
  const calls = [];
  for (const e of events) if (e.type === "call_writing") calls[e.index] = (calls[e.index] ?? "") + e.delta;
  return calls;
}

describe("a call that is written", () => {
  const chat = (url) => new ChatProvider({ name: "compat", baseURL: url, apiKey: "k", reasoningEffort: false, maxRetries: 0 });
  const part = (tool_calls, extra = {}) => ({ id: "c1", model: "m", choices: [{ index: 0, delta: { tool_calls }, ...extra }] });
  const begins = (index, name) => part([{ index, id: `id${index}`, type: "function", function: { name, arguments: "" } }]);
  const goesOn = (index, args) => part([{ index, function: { arguments: args } }]);
  const end = [part([], { finish_reason: "tool_calls" }), "[DONE]"];

  test("chat: with the beginning of the next call", async () => {
    const sse = [begins(0, "list"), goesOn(0, LIST.slice(0, 7)), goesOn(0, LIST.slice(7)), begins(1, "write"), goesOn(1, '{"path":"a"}'), ...end];
    assert.deepEqual(await sample(chat, sse), {
      events: [...writing(0, "list", LIST.slice(0, 7), LIST.slice(7)), written, ...writing(1, "write", '{"path":"a"}')],
      calls: ["list", "write"],
    });
  });

  test("chat: a call whose arguments are no JSON is not told of", async () => {
    const sse = [begins(0, "list"), goesOn(0, '{"steps":'), begins(1, "write"), goesOn(1, "{}"), ...end];
    assert.deepEqual(await sample(chat, sse), {
      events: [...writing(0, "list", '{"steps":'), ...writing(1, "write", "{}")],
      calls: ["list", "write"],
    });
  });

  test("chat: calls that begin before their arguments come are not told of as empty", async () => {
    const sse = [begins(0, "list"), begins(1, "write"), goesOn(0, LIST), goesOn(1, '{"path":"a"}'), ...end];
    assert.deepEqual(await sample(chat, sse), {
      events: [...writing(0, "list", LIST), ...writing(1, "write", '{"path":"a"}')],
      calls: ["list", "write"],
    });
  });

  test("chat: calls of one tool that come at the same time are told apart by their number", async () => {
    const sse = [begins(0, "read"), begins(1, "read"), goesOn(0, '{"path"'), goesOn(1, '{"path":'), goesOn(0, ':"a"}'), goesOn(1, '"b"}'), ...end];
    const { events } = await sample(chat, sse);
    assert.deepEqual(joined(events), ['{"path":"a"}', '{"path":"b"}']);
  });

  test("chat: with its own number, also when a host gives each call the index 0 and an id of its own", async () => {
    const second = { type: "call_written", index: 1, name: "read", input: { path: "b" } };
    const names = [
      ["list", LIST],
      ["read", '{"path":"b"}'],
      ["read", '{"path":"c"}'],
    ];
    const events = [...writing(0, "list", LIST), written, ...writing(1, "read", names[1][1]), second, ...writing(2, "read", names[2][1])];
    const counted = names.flatMap(([name, args], i) => [begins(i, name), goesOn(i, args)]);
    assert.deepEqual(await sample(chat, [...counted, ...end]), { events, calls: ["list", "read", "read"] });
    const zeros = names.map(([name, args], i) => part([{ index: 0, id: `id${i}`, type: "function", function: { name, arguments: args } }]));
    assert.deepEqual(await sample(chat, [...zeros, ...end]), { events, calls: ["list", "read", "read"] });
  });

  test("chat: a piece that is null, as some hosts send, adds nothing", async () => {
    const sse = [
      part([{ index: 0, id: "id0", type: "function", function: { name: "list", arguments: null } }]),
      goesOn(0, LIST),
      goesOn(0, null),
      ...end,
    ];
    assert.deepEqual((await sample(chat, sse)).events, writing(0, "list", LIST));
  });

  test("chat: a name that comes late or in two pieces loses nothing of the arguments", async () => {
    const late = [
      part([{ index: 0, id: "id0", type: "function", function: { arguments: '{"path":' } }]),
      part([{ index: 0, function: { name: "read" } }]),
    ];
    assert.deepEqual((await sample(chat, [...late, goesOn(0, '"a"}'), ...end])).events, writing(0, "read", '{"path":', '"a"}'));
    const halves = [
      part([{ index: 0, id: "id0", type: "function", function: { name: "wri", arguments: "{" } }]),
      part([{ index: 0, function: { name: "te", arguments: "}" } }]),
    ];
    assert.deepEqual((await sample(chat, [...halves, ...end])).events, [...writing(0, "wri", "{"), ...writing(0, "write", "}")]);
  });

  test("responses: when its item is done and another begins; done twice is told once", async () => {
    const responses = (url) => new ResponsesProvider({ name: "openai", baseURL: url, apiKey: "k", maxRetries: 0 });
    const { events, calls } = await sample(responses, [
      { type: "response.output_item.added", output_index: 0, item: { type: "function_call", name: "list" } },
      { type: "response.function_call_arguments.delta", output_index: 0, delta: LIST },
      { type: "response.output_item.done", output_index: 0, item: { type: "function_call", name: "list", arguments: LIST } },
      { type: "response.output_item.done", output_index: 0, item: { type: "function_call", name: "list", arguments: LIST } },
      { type: "response.output_item.added", output_index: 1, item: { type: "message" } },
      { type: "response.output_text.delta", output_index: 1, delta: "more" },
      { type: "response.completed", response: { id: "r", model: "m", usage: { input_tokens: 5, output_tokens: 2 } } },
    ]);
    assert.deepEqual(events, [...writing(0, "list", LIST), written, { type: "text", delta: "more" }]);
    assert.deepEqual(calls, ["list"]);
  });

  test("responses: the number counts calls and not items", async () => {
    const responses = (url) => new ResponsesProvider({ name: "openai", baseURL: url, apiKey: "k", maxRetries: 0 });
    const call = (output_index, delta) => [
      { type: "response.output_item.added", output_index, item: { type: "function_call", name: "read" } },
      { type: "response.function_call_arguments.delta", output_index, delta },
      { type: "response.output_item.done", output_index, item: { type: "function_call", name: "read", arguments: delta } },
    ];
    const { events } = await sample(responses, [
      { type: "response.output_item.added", output_index: 0, item: { type: "message" } },
      ...call(1, '{"path":"a"}'),
      ...call(2, '{"path":"b"}'),
      { type: "response.completed", response: { id: "r", model: "m", usage: { input_tokens: 5, output_tokens: 2 } } },
    ]);
    const first = { type: "call_written", index: 0, name: "read", input: { path: "a" } };
    assert.deepEqual(events, [...writing(0, "read", '{"path":"a"}'), first, ...writing(1, "read", '{"path":"b"}')]);
  });

  test("responses: arguments that come only with the end of the item, or their last part, are told of there", async () => {
    const responses = (url) => new ResponsesProvider({ name: "openai", baseURL: url, apiKey: "k", maxRetries: 0 });
    const added = (output_index) => ({ type: "response.output_item.added", output_index, item: { type: "function_call", name: "list" } });
    const done = (output_index) => ({
      type: "response.output_item.done",
      output_index,
      item: { type: "function_call", name: "list", arguments: LIST },
    });
    const { events, calls } = await sample(responses, [
      added(0),
      done(0),
      done(0),
      added(1),
      { type: "response.function_call_arguments.delta", output_index: 1, delta: LIST.slice(0, 5) },
      done(1),
      { type: "response.completed", response: { id: "r", model: "m", usage: { input_tokens: 5, output_tokens: 2 } } },
    ]);
    assert.deepEqual(events, [...writing(0, "list", LIST), written, ...writing(1, "list", LIST.slice(0, 5), LIST.slice(5))]);
    assert.deepEqual(calls, ["list", "list"]);
  });

  describe("anthropic", () => {
    const anthropic = (url) =>
      new AnthropicProvider({ client: new Anthropic({ apiKey: "k", baseURL: url.replace(/\/v1$/, ""), maxRetries: 0 }), compat: true });
    const start = {
      type: "message_start",
      message: {
        id: "m1",
        type: "message",
        role: "assistant",
        model: "m",
        content: [],
        stop_reason: null,
        usage: { input_tokens: 5, output_tokens: 0 },
      },
    };
    const begins = (index, name) => ({
      type: "content_block_start",
      index,
      content_block: name ? { type: "tool_use", id: `t${index}`, name, input: {} } : { type: "text", text: "" },
    });
    const goesOn = (index, partial_json) => ({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json } });
    const says = (index, text) => ({ type: "content_block_delta", index, delta: { type: "text_delta", text } });
    const ends = (index) => ({ type: "content_block_stop", index });
    const end = [{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } }, { type: "message_stop" }];

    test("when its block has ended and another begins; not the one that ends the reply", async () => {
      const sse = [start, begins(0, "list"), goesOn(0, LIST), ends(0), begins(1), says(1, "more"), ends(1)];
      const { events, calls } = await sample(anthropic, [...sse, begins(2, "write"), goesOn(2, '{"path":"a"}'), ends(2), ...end]);
      assert.deepEqual(events, [...writing(0, "list", LIST), written, { type: "text", delta: "more" }, ...writing(1, "write", '{"path":"a"}')]);
      assert.deepEqual(calls, ["list", "write"]);
    });

    test("a call without arguments still counts", async () => {
      const sse = [start, begins(0), says(0, "x"), ends(0), begins(1, "list"), ends(1), begins(2, "list"), goesOn(2, LIST), ends(2), ...end];
      assert.deepEqual((await sample(anthropic, sse)).events, [{ type: "text", delta: "x" }, ...writing(1, "list", LIST)]);
    });

    test("with its own input when the blocks of two calls overlap", async () => {
      const sse = [start, begins(0, "list"), begins(1, "shell"), goesOn(0, LIST), ends(0), begins(2), goesOn(1, '{"command":"x"}'), ends(1), ends(2)];
      assert.deepEqual((await sample(anthropic, [...sse, ...end])).events, [
        ...writing(0, "list", LIST),
        written,
        ...writing(1, "shell", '{"command":"x"}'),
      ]);
    });
  });
});

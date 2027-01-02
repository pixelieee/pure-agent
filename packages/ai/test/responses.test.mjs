// ResponsesProvider effort fitting after a 400 refusal. Local stub, no network.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ProviderError, ResponsesProvider } from "@pure-agent/ai";
import { stubServer } from "../../../test/helpers.mjs";

const done = (model) => ({
  sse: [
    {
      type: "response.completed",
      response: { id: "resp_1", model, status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 5 } },
    },
  ],
});

const rejectEffort = (model, sent, supported) => {
  const list = supported.map((l) => `'${l}'`).join(", ");
  return {
    status: 400,
    body: {
      error: {
        code: "unsupported_value",
        message: `Unsupported value: '${sent}' is not supported with the '${model}' model. Supported values are: ${list}.`,
        param: "reasoning.effort",
        type: "invalid_request_error",
      },
    },
  };
};

const request = (model, effort) => ({
  model,
  system: "s",
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  maxTokens: 64,
  effort,
  showThinking: false,
  fallbacks: false,
});

const ctx = (events = []) => ({ signal: new AbortController().signal, emit: (e) => events.push(e) });

describe("responses effort refit", () => {
  test("later turns refit each requested effort to the learned levels instead of pinning the first fallback", async (t) => {
    const supported = ["low", "medium", "high"];
    const stub = await stubServer((q) => {
      const sent = q.body.reasoning?.effort;
      return supported.includes(sent) ? done(q.body.model) : rejectEffort(q.body.model, sent, supported);
    });
    t.after(() => stub.close());

    const p = new ResponsesProvider({ baseURL: stub.url, apiKey: "k", maxRetries: 0 });
    const retries = [];
    for (const effort of ["max", "low", "medium", "minimal", "xhigh", "max"]) {
      await p.sample(request("custom-reasoner", effort), ctx(retries));
    }

    assert.deepEqual(
      stub.requests.map((q) => q.body.reasoning?.effort),
      ["max", "high", "low", "medium", "low", "high", "high"],
    );
    assert.deepEqual(
      retries.filter((e) => e.type === "retry").map((e) => e.reason),
      ["retrying with effort high: custom-reasoner doesn't take max"],
    );
  });

  test("falling back up from minimal does not cap later high requests", async (t) => {
    const supported = ["low", "medium", "high"];
    const stub = await stubServer((q) => {
      const sent = q.body.reasoning?.effort;
      return supported.includes(sent) ? done(q.body.model) : rejectEffort(q.body.model, sent, supported);
    });
    t.after(() => stub.close());

    const p = new ResponsesProvider({ baseURL: stub.url, apiKey: "k", maxRetries: 0 });
    for (const effort of ["minimal", "high", undefined]) {
      await p.sample(request("custom-reasoner", effort), ctx());
    }

    assert.deepEqual(
      stub.requests.map((q) => q.body.reasoning?.effort),
      ["minimal", "low", "high", "low"],
    );
  });

  test("learned levels are tracked per model and handle Object.prototype names safely", async (t) => {
    const byModel = new Map([
      ["constructor", ["low", "high"]],
      ["other-model", ["low", "medium", "high", "max"]],
    ]);
    const stub = await stubServer((q) => {
      const supported = byModel.get(q.body.model);
      const sent = q.body.reasoning?.effort;
      return supported.includes(sent) ? done(q.body.model) : rejectEffort(q.body.model, sent, supported);
    });
    t.after(() => stub.close());

    const p = new ResponsesProvider({ baseURL: stub.url, apiKey: "k", maxRetries: 0 });
    await p.sample(request("constructor", "max"), ctx());
    await p.sample(request("constructor", "medium"), ctx());
    await p.sample(request("other-model", "max"), ctx());

    assert.deepEqual(
      stub.requests.map((q) => [q.body.model, q.body.reasoning?.effort]),
      [
        ["constructor", "max"],
        ["constructor", "high"],
        ["constructor", "low"],
        ["other-model", "max"],
      ],
    );
  });

  test("does not loop when a server rejects an already-learned level or lists only the rejected level", async (t) => {
    const stub = await stubServer((q) => {
      const sent = q.body.reasoning?.effort;
      if (q.body.model === "same-level") return rejectEffort(q.body.model, sent, [sent]);
      if (sent === "max") return rejectEffort(q.body.model, sent, ["low", "medium", "high"]);
      if (sent === "medium") return rejectEffort(q.body.model, sent, ["low"]);
      return done(q.body.model);
    });
    t.after(() => stub.close());

    const p = new ResponsesProvider({ baseURL: stub.url, apiKey: "k", maxRetries: 0 });
    await assert.rejects(p.sample(request("same-level", "high"), ctx()), ProviderError);
    assert.equal(stub.requests.length, 1, "does not retry with the same rejected effort");

    await p.sample(request("flaky-model", "max"), ctx());
    await assert.rejects(p.sample(request("flaky-model", "medium"), ctx()), ProviderError);
    assert.deepEqual(
      stub.requests.slice(1).map((q) => q.body.reasoning?.effort),
      ["max", "high", "medium"],
    );
  });

  test("concurrent requests that fail before either learns the levels both retry cleanly", async (t) => {
    let release;
    const allIn = new Promise((r) => {
      release = r;
    });
    let waiting = 0;
    const stub = await stubServer(async (q) => {
      const sent = q.body.reasoning?.effort;
      if (sent !== "max") return done(q.body.model);
      if (++waiting === 2) release();
      await allIn;
      return rejectEffort(q.body.model, sent, ["low", "medium", "high"]);
    });
    t.after(() => stub.close());

    const p = new ResponsesProvider({ baseURL: stub.url, apiKey: "k", maxRetries: 0 });
    await Promise.all([p.sample(request("shared-model", "max"), ctx()), p.sample(request("shared-model", "max"), ctx())]);
    assert.deepEqual(
      stub.requests.map((q) => q.body.reasoning?.effort),
      ["max", "max", "high", "high"],
    );
  });

  test("parses only the supported values list across wordings and reports the rejected sent effort", async (t) => {
    const supported = ["low", "medium"];
    for (const format of [
      (sent) => `Supported values are 'low' and 'medium'. '${sent}' is not supported.`,
      (sent) => `Supported values are 'low' and 'medium', but '${sent}' is not supported.`,
      (sent) => `'${sent}' is not supported. Supported values are:\n'low', 'medium'`,
    ]) {
      const stub = await stubServer((q) => {
        const sent = q.body.reasoning?.effort;
        if (supported.includes(sent)) return done(q.body.model);
        return {
          status: 400,
          body: { error: { code: "unsupported_value", message: format(sent), param: "reasoning.effort", type: "invalid_request_error" } },
        };
      });
      t.after(() => stub.close());

      const p = new ResponsesProvider({ baseURL: stub.url, apiKey: "k", maxRetries: 0 });
      const retries = [];
      for (const effort of ["low", "high", "high"]) {
        await p.sample(request("gpt-5-pro", effort), ctx(retries));
      }

      assert.deepEqual(
        stub.requests.map((q) => q.body.reasoning?.effort),
        ["high", "low", "medium", "medium"],
      );
      assert.deepEqual(
        retries.filter((e) => e.type === "retry").map((e) => e.reason),
        ["retrying with effort low: gpt-5-pro doesn't take high"],
      );
    }
  });
});

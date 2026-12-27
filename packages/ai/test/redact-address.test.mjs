// What takes an endpoint's address out of a text (providers/redact-address.ts).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ChatProvider, ResponsesProvider } from "@pure-agent/ai";
import { stubServer } from "../../../test/helpers.mjs";
import { addressRemover } from "../dist/providers/redact-address.js";

describe("addressRemover()", () => {
  const cases = (baseURL, texts) => {
    const clean = addressRemover(baseURL);
    for (const [text, expected] of Object.entries(texts)) assert.equal(clean(text), expected, `${baseURL}: ${text}`);
  };

  test("the address, its host and its path, in any case and as JSON writes them", () => {
    cases("https://Gate.corp.example:8443/team-7/ai/v1/", {
      "POST https://gate.corp.example:8443/team-7/ai/v1/chat/completions failed": "POST [address]/chat/completions failed",
      "no route from https://gate.corp.example:8443/other": "no route from [address]/other",
      "GATE.CORP.EXAMPLE:8443 is down": "[address] is down",
      "certificate of gate.corp.example": "certificate of [address]",
      "no route /team-7/ai/v1/x": "no route [address]/x",
      '{"at":"https:\\/\\/gate.corp.example:8443\\/team-7\\/ai\\/v1"}': '{"at":"[address]"}',
    });
    cases("http://10.0.0.3:8000/v1", { "10.0.0.3:8000 or 10.0.0.3": "[address] or [address]" });
    cases("http://[fd00::3]:8000/v1", { "[fd00::3]:8000 or fd00::3": "[address] or [address]" });
    cases("https://bücher.example/v1", { "bücher.example is xn--bcher-kva.example": "[address] is [address]" });
  });

  test("ordinary words that are a part of it stay", () => {
    cases("https://gate.example/api/v1", {
      "the api has no v1 of this model": "the api has no v1 of this model",
      "see https://docs.example.org/api/v1/errors": "see https://docs.example.org/api/v1/errors",
    });
    cases("https://gate.example/inference/v1", { "inference failed at /inference/v1/x": "inference failed at [address]/x" });
    cases("http://model:8000/v1", { "the model is not at http://model:8000/v1 or model:8000": "the model is not at [address] or [address]" });
    cases("http://localhost/v1", { "localhost, http://localhost/v1/x": "localhost, [address]/x" });
  });

  test("a part of the path that may be a token, also alone or shortened; what else an address may hold", () => {
    const token = "9f2c71d04be84a";
    cases(`https://gate.example/t/${token}/v1`, {
      [`unknown tenant ${token}`]: "unknown tenant [address]",
      "unknown tenant 9f2c***e84a": "unknown tenant [address]",
    });
    cases("https://gate.example/a%20team-71/v1", { 'unknown "a team-71" at /a team-71/v1': 'unknown "[address]" at [address]' });
    cases("https://someone:pass-word-1@gate.example/v1?sig=abcd-efgh-1", {
      "refused pass-word-1 with abcd-efgh-1 at gate.example": "refused [address] with [address] at [address]",
    });
  });

  test("no address: the text stays", () => {
    assert.equal(addressRemover("")("a text"), "a text");
    assert.equal(addressRemover("not one")("not one"), "not one");
  });
});

test("a key that begins as the address does, and an answer that is no JSON", async () => {
  const stub = await stubServer((r) => ({ body: `<p>${r.headers.host} does not take 127.0.0.1-key-9f2c</p>` }));
  try {
    for (const Provider of [ChatProvider, ResponsesProvider])
      await assert.rejects(new Provider({ name: "p", baseURL: stub.url, apiKey: "127.0.0.1-key-9f2c" }).listModels(), {
        message: "p: unexpected model list: <p>[address] does not take [API key]</p>",
      });
  } finally {
    await stub.close();
  }
});

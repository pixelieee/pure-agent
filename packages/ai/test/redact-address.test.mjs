// What takes an endpoint's address out of a text (providers/redact-address.ts).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ChatProvider, ResponsesProvider } from "@pure-agent/ai";
import { stubServer } from "../../../test/helpers.mjs";
import { addressRemover } from "../dist/providers/redact-address.js";

describe("addressRemover()", () => {
  const cases = (baseURL, texts, model) => {
    const clean = addressRemover(baseURL);
    for (const [text, expected] of Object.entries(texts)) assert.equal(clean(text, model), expected, `${baseURL}: ${text}`);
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

  test("a host is told from a longer name, and found after an escape", () => {
    cases("https://ai.example/v1", {
      "openai.example, my-ai.example and ai.examples": "openai.example, my-ai.example and ai.examples",
      "eu.ai.example, ai.example.": "eu.[address], [address].",
      '{"at":"\\nai.example"} https%3A%2F%2Fai.example%2Fv1': '{"at":"\\n[address]"} https%3A%2F%2F[address]%2Fv1',
    });
    cases("http://10.0.0.3:8000/v1", { "10.0.0.31, 110.0.0.3 and 10.0.0.3:80001": "10.0.0.31, 110.0.0.3 and [address]:80001" });
  });

  test("a name is found right beside the letters of another alphabet, and after a colour", () => {
    cases("https://gate.example:8443/team/ai/v1", {
      "节点gate.example不可用": "节点[address]不可用",
      "请求https://gate.example:8443/team/ai/v1失败": "请求[address]失败",
      "路径/team/ai/v1不存在": "路径[address]不存在",
      "\x1b[31mgate.example\x1b[0m": "\x1b[31m[address]\x1b[0m",
      '{"at":"\\u001b[1;31mgate.example:8443"}': '{"at":"\\u001b[1;31m[address]"}',
      "Égate.example": "Égate.example",
    });
    cases("https://someone:hunter@gate.example/v1", { 密码hunter错误: "密码[address]错误" });
  });

  test("a password and the values of a query, also short ones and words, plain and in base64", () => {
    const base64 = (text) => Buffer.from(text).toString("base64");
    cases("https://someone:hunter@gate.example/v1?key=opensesame&v=q7", {
      "hunter and opensesame and q7 are wrong; the hunters and q71 stay": "[address] and [address] and [address] are wrong; the hunters and q71 stay",
      [`Basic ${base64("someone:hunter")} or ${base64("hunter")} or ${base64("opensesame")}`]: "Basic [address] or [address] or [address]",
    });
    cases("https://someone:a%2Fb%3D@gate.example/v1?sig=ab%2Fcd%3D&s=x+y", {
      "a%2Fb%3D, a%2fb%3d, a/b=": "[address], [address], [address]",
      "?sig=ab%2Fcd%3D&s=x+y": "?sig=[address]&s=[address]",
      "ab%2fcd%3d, ab/cd=, x y, x%20y": "[address], [address], [address], [address]",
    });
    cases("https://someone:p%C3%A4ss@gate.example/v1", { [`päss or p%C3%A4ss or ${base64("someone:päss")}`]: "[address] or [address] or [address]" });
  });

  test("the model's name stays, also when it is a part of the path", () => {
    const url = "https://gate.example/deployments/gpt-4.1-mini-eu/v1";
    const texts = {
      "The model `gpt-4.1-mini-eu` does not exist at /deployments/gpt-4.1-mini-eu/v1.": "The model `gpt-4.1-mini-eu` does not exist at [address].",
      "no gpt-4.1-mini-eu-2 here": "no [address]-2 here",
    };
    cases(url, texts, "gpt-4.1-mini-eu");
    cases(url, { "no gpt-4.1-mini-eu": "no [address]" }, "another");
    cases("https://gate.example/large-model-7/v1?key=my-large-model-7-key", { "no my-large-model-7-key": "no [address]" }, "large-model-7");
    cases("https://gate.example/v1?key=large%20model", { "refused large model": "refused [address]" }, "model");
  });

  test("a very long text is cut, and no piece of what is hidden is left at its end", () => {
    const clean = addressRemover("https://gate.example/deployments/large-model-7/v1?key=opensesame");
    for (const model of [undefined, "m", "large-model-7", "m".repeat(200_000)])
      for (const word of ["m ", "large-model-7 ", "opensesame "]) {
        const out = clean(word.repeat(200_000), model);
        assert.ok(out.length <= 64 * 1024 && out.length > 40_000, `${out.length}`);
        assert.match(out, /^(?:(?:m|large-model-7|\[address\]) )*(?:m|\[address\]|l[a-z-]*7?)?$/);
      }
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

// How the tests start pure: nothing of whoever runs them reaches it, and it reaches nothing outside this machine.
import assert from "node:assert/strict";
import { test } from "node:test";
import { api, client, start, tmp } from "./cli-harness.mjs";
import { pureEnv, startPure } from "./start-pure.mjs";

test("the user's keys, addresses, settings and proxies stay out", (t) => {
  const theirs = {
    ANTHROPIC_API_KEY: "theirs",
    ANTHROPIC_AUTH_TOKEN: "theirs",
    ANTHROPIC_BASE_URL: "https://theirs.example",
    ANTHROPIC_PROFILE: "theirs",
    OPENAI_API_KEY: "theirs",
    DEEPSEEK_API_KEY: "theirs",
    CORP_BASE_URL: "theirs",
    PURE_PROVIDER: "theirs",
    HTTPS_PROXY: "theirs",
  };
  const before = { ...process.env };
  t.after(() => {
    for (const name of Object.keys(theirs)) name in before ? (process.env[name] = before[name]) : delete process.env[name];
  });
  Object.assign(process.env, theirs);
  const env = pureEnv({ OPENAI_API_KEY: "made-up", OPENAI_BASE_URL: "http://127.0.0.1:1" });
  assert.equal(env.OPENAI_API_KEY, "made-up");
  assert.ok(!Object.values(env).some((v) => v.includes("theirs")));
  assert.equal(env.PURE_HOME, process.env.PURE_HOME);
});

test("it does not start with an address that is not on this machine, or with a key and none", () => {
  const url = (ANTHROPIC_BASE_URL) => () => startPure(["--version"], { env: { ANTHROPIC_API_KEY: "made-up", ANTHROPIC_BASE_URL } });
  assert.throws(url("https://api.anthropic.com"), /ANTHROPIC_BASE_URL is not on 127\.0\.0\.1/);
  assert.throws(url("http://127.0.0.1.nip.io"), /not on 127\.0\.0\.1/);
  assert.throws(url(undefined), /ANTHROPIC_BASE_URL is undefined/);
  assert.throws(() => pureEnv({ OPENAI_API_KEY: "made-up" }), /OPENAI_API_KEY needs OPENAI_BASE_URL/);
  assert.throws(() => start(["--version"], { ANTHROPIC_BASE_URL: undefined }), /undefined/);
});

test("a provider's real address that a test left to pure is not reached; the stub is", async () => {
  api.reply = () => ({ text: "from the stub" });
  const near = await client(["-C", tmp()]);
  assert.equal((await near.run("hi")).result, "from the stub");
  await near.close();
  const far = await client(["-C", tmp()], { ANTHROPIC_BASE_URL: "" });
  const { result, message } = await far.ask({ type: "check_provider", name: "anthropic" });
  assert.equal(result, "no_connection");
  assert.match(message, /api\.anthropic\.com failed: ECONNREFUSED/);
  await far.close();
});

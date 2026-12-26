import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { maskOf } from "../dist/mask.js";

describe("maskOf()", () => {
  test("puts a mark in place of each value, the longer one first, and leaves the rest", () => {
    const mask = maskOf({
      command: "npx",
      args: ["-y", "serve-it", "abc-12", "abc-12345", "--url=https://h.test/a?t=q-9876"],
      env: { MODE: "fast" },
    });
    assert.equal(
      mask("server serve-it -y abc-12345 abc-12 q-9876 fast MODE npx"),
      "server <args[1]> -y <args[3]> <args[2]> <args[4] query> fast MODE npx",
    );
    assert.equal(maskOf({ command: "npx" })("npx: not found"), "npx: not found");
  });

  test("a value from elsewhere is taken out by its name, also a short one, in part of a word, or in base64", () => {
    const secrets = { TOKEN: "ab12", FLAG: "on", DIR: process.cwd() };
    const mask = maskOf({ command: "x", args: ["--key=ab12", process.cwd()] }, undefined, secrets);
    const basic = Buffer.from("ab12").toString("base64");
    assert.equal(mask(`xab12y ${basic} on --key=ab12 in ${process.cwd()}`), `x<TOKEN>y <TOKEN> on <args[0]> in ${process.cwd()}`);
  });

  test("a text whose start is cut off in the middle of a value", () => {
    const mask = maskOf({ command: "x", args: ["key-1234567890"] });
    assert.equal(mask("4567890 failed: key-1234567890", true), "<args[0]> failed: <args[0]>");
    assert.equal(mask("4567890 failed"), "4567890 failed");
    assert.equal(mask("890", true), "<args[0]>");
    assert.equal(mask("other", true), "other");
  });

  test("a key in the path of a URL, a database's login, and values with characters of their own", () => {
    const url = "https://h.test/s/0123456789abcdef0123/mcp";
    const mask = maskOf({ url, headers: { A: "x$^(y)" } });
    assert.equal(mask(`at ${url} with x$^(y)`), "at https://h.test/s/<url path>/mcp with <headers.A>");
    const db = maskOf({ command: "x", env: { DB: "postgres://root:p%40ss@h/d" } });
    assert.equal(db("root p@ss"), "<env.DB login> <env.DB login>");
  });

  test("a value that follows a name, in words, in JSON, or written as in a URL or a login", () => {
    const key = "k3y/With+chars==";
    const cases = [
      ["args[1]", { args: ["-e", `GITHUB_TOKEN=${key}`] }],
      ["args[1]", { args: ["--header", `X-Key: ${key}`] }],
      ["args[0]", { args: [`/key:${key}`] }],
      ["args[0]", { args: [`--env=A=${key}`] }],
      ["env.HEADER", { env: { HEADER: `Bearer ${key}` } }],
      ["env.CONFIG", { env: { CONFIG: JSON.stringify({ api: { key } }) } }],
    ];
    for (const [mark, config] of cases)
      for (const text of [key, encodeURIComponent(key)]) assert.equal(maskOf({ command: "x", ...config })(`no: ${text}.`), `no: <${mark}>.`);
    const login = maskOf({ url: "https://me:p%40ss@h.test/" });
    assert.equal(login(`Basic ${Buffer.from("me:p@ss").toString("base64")}`), "Basic <url login>");
  });

  test("the forms of a header, a hyphen in a name, and a short password", () => {
    for (const [config, text, want] of [
      [{ url: "https://h.test/", headers: { Cookie: "sid=swordfish; b=1" } }, "bad sid: swordfish", "bad sid: <headers.Cookie>"],
      [{ url: "https://h.test/", headers: { Authorization: 'Token token="swordfish"' } }, "bad token swordfish", "bad token <headers.Authorization>"],
      [{ url: "https://h.test/", headers: { Authorization: "Bearer salmon" } }, "Bearer salmon", "<headers.Authorization>"],
      [{ command: "x", args: ["--api-key", "salmon"] }, "no salmon", "no <args[1]>"],
      [{ command: "x", args: ["-H", "X-Api-Key: salmon"] }, "no salmon", "no <args[1]>"],
      [{ command: "x", args: ["-H", "Authorization: Bearer salmon"] }, "no salmon", "no <args[1]>"],
      [{ command: "x", env: { API_KEY: "abcdefghijklmnopqrst" } }, "\x1b[31mabcdefghijklmnopqrst", "\x1b[31m<env.API_KEY>"],
      [{ command: "x", env: { DB: "Server=h;Password=hunt;" } }, "no hunt", "no <env.DB>"],
      [{ command: "x", args: ["--port", "3000"] }, "port 3000: after 30000 ms", "port <args[1]>: after 30000 ms"],
    ])
      assert.equal(maskOf(config)(text), want);
  });

  test("a very large value: a plain error stays, one that repeats the value is not shown", () => {
    const value = "k-1".repeat(20_000);
    const mask = maskOf({ command: "x", args: [value, "key-1234567890"] });
    assert.equal(mask("no key-1234567890"), "no <args[1]>");
    assert.doesNotMatch(mask(`no ${value}`), /k-1k-1/);
  });

  test("a plain word stays unless a name says that it is a key, and so does a path on this disk", () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "pure-mask-"));
    mkdirSync(path.join(cwd, "data"));
    const args = ["read", cwd, "./data", `--root=${cwd}`, "--password", "swordfish"];
    const mask = maskOf({ command: "x", args, env: { NODE_ENV: "production", APP_SECRET: "salmon" } }, cwd);
    const text = `cannot read ${cwd} or ./data in production`;
    assert.equal(mask(text), text);
    assert.equal(mask("swordfish salmon"), "<args[5]> <env.APP_SECRET>");
  });
});

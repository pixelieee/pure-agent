import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { maskOf } from "../dist/mask.js";

describe("maskOf()", () => {
  test("puts a mark in place of each value, the longer one first, and leaves the rest", () => {
    const mask = maskOf({ command: "npx", args: ["-y", "serve", "abc-12", "abc-12345", "--url=https://h.test/a?t=q-9876"], env: { MODE: "fast" } });
    assert.equal(
      mask("server serve -y abc-12345 abc-12 q-9876 fast MODE npx"),
      "server <args[1]> -y <args[3]> <args[2]> <args[4] query> fast MODE npx",
    );
    assert.equal(maskOf({ command: "npx" })("npx: not found"), "npx: not found");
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
});

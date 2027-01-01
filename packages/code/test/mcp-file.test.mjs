// Changing the user's own mcp.json (config/mcp-file.ts), and what common/change-file.ts holds to in any file.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { changeFile, versionIn } from "../dist/common/change-file.js";
import { removeServer, saveServer } from "../dist/config/mcp-file.js";

/** A home whose mcp.json holds this; nothing for no file. */
function home(raw) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pure-mcp-file-"));
  const file = path.join(dir, "mcp.json");
  if (raw !== undefined) fs.writeFileSync(file, typeof raw === "string" ? raw : JSON.stringify(raw));
  return { dir, file, read: () => JSON.parse(fs.readFileSync(file, "utf8")) };
}

describe("saveServer", () => {
  test("adds one, also when there is no file yet", () => {
    const h = home();
    saveServer(h.dir, "docs", { url: "https://docs.example/mcp" });
    assert.deepEqual(h.read(), { mcpServers: { docs: { url: "https://docs.example/mcp" } } });
  });

  test("changes the named fields only: null removes one, env goes by name, and the rest of the file stays", () => {
    const other = { command: "x", unknown: 1 };
    const h = home({ note: "mine", mcpServers: { a: { command: "a", args: ["1"], cwd: "/x", env: { KEY: "secret", OLD: "1" } }, other } });
    saveServer(h.dir, "a", { args: ["2"], cwd: null, env: { OLD: null, NEW: "2" } });
    assert.deepEqual(h.read(), { note: "mine", mcpServers: { a: { command: "a", args: ["2"], env: { KEY: "secret", NEW: "2" } }, other } });
  });

  test("a server that could not be used is not saved, nor anything in a broken file", () => {
    for (const [raw, name, patch, error] of [
      [{ mcpServers: {} }, "a", { args: ["x"] }, /not saved: a: set either "command"/],
      [{ mcpServers: {} }, "a__b", { command: "x" }, /not saved: server name/],
      [{ mcpServers: {} }, "a", { command: "x", typo: 1 }, /unknown key "typo"/],
      ["{ broken", "a", { command: "x" }, /does not hold a JSON object; nothing was saved/],
      [{ mcpServers: [] }, "a", { command: "x" }, /"mcpServers" in .* is not an object/],
    ]) {
      const h = home(raw);
      const before = fs.readFileSync(h.file, "utf8");
      assert.throws(() => saveServer(h.dir, name, patch), error);
      assert.equal(fs.readFileSync(h.file, "utf8"), before);
    }
  });

  test('variables and other programs\' keys in the file do not stand in the way of a change; "enabled" counts then', () => {
    const h = home({
      mcpServers: {
        a: { url: "${PURE_TEST_NOT_SET}", headers: { Authorization: "k" }, disabled: true, alwaysAllow: [] },
        b: { command: "x", disabledTools: ["rm"] },
      },
    });
    saveServer(h.dir, "a", { exposure: "direct" });
    assert.equal(h.read().mcpServers.a.disabled, true);
    assert.throws(() => saveServer(h.dir, "a", { enabled: null }), /not saved: a: PURE_TEST_NOT_SET is not set/);
    saveServer(h.dir, "a", { url: "http://${PURE_TEST_NOT_SET:-localhost}/mcp", headers: null, enabled: null });
    assert.deepEqual(h.read().mcpServers.a, { url: "http://${PURE_TEST_NOT_SET:-localhost}/mcp", alwaysAllow: [], exposure: "direct" });

    assert.throws(() => saveServer(h.dir, "b", { args: ["1"] }), /not saved: b: "disabledTools" is not known here/);
    assert.throws(() => saveServer(h.dir, "b", { disabledTools: null, autoApprove: ["read"] }), /not saved: b: "autoApprove"/);
    saveServer(h.dir, "b", { disabledTools: null });
    assert.deepEqual(h.read().mcpServers.b, { command: "x" });
  });

  test("headers do not go along to another address unless they are given again", () => {
    const h = home({ mcpServers: { a: { url: "https://a.example/mcp", headers: { Authorization: "secret" } } } });
    saveServer(h.dir, "a", { url: "https://a.example/v2" });
    assert.throws(
      () => saveServer(h.dir, "a", { url: "https://b.example/mcp" }),
      (e) => /needs its headers again.*Authorization/.test(e.message) && !e.message.includes("secret"),
    );
    assert.equal(h.read().mcpServers.a.url, "https://a.example/v2");
    saveServer(h.dir, "a", { url: "https://b.example/mcp", headers: { Authorization: null } });
    assert.deepEqual(h.read().mcpServers.a, { url: "https://b.example/mcp", headers: {} });
  });
});

test("removeServer takes out one, also one that pure can't use, and throws for one that is not there", () => {
  const h = home({ note: 1, mcpServers: { a: { typo: 1 }, b: { command: "b" } } });
  removeServer(h.dir, "a");
  assert.deepEqual(h.read(), { note: 1, mcpServers: { b: { command: "b" } } });
  assert.throws(() => removeServer(h.dir, "a"), /no MCP server named "a"/);
  assert.throws(() => removeServer(h.dir, "constructor"), /no MCP server named/);
});

describe("changeFile", () => {
  test("a version that is no longer the file's is refused, and so is a file that came meanwhile", () => {
    const h = home("one");
    const version = versionIn(h.file);
    changeFile(h.file, (text) => `${text} two`, version);
    assert.equal(fs.readFileSync(h.file, "utf8"), "one two");
    assert.throws(() => changeFile(h.file, () => "three", version), /has changed since it was read; nothing was saved/);
    assert.throws(() => changeFile(h.file, () => "three", null), /has changed since it was read/);
    assert.equal(fs.readFileSync(h.file, "utf8"), "one two");
    const fresh = path.join(h.dir, "new", "file.md");
    assert.equal(versionIn(fresh), null);
    changeFile(fresh, (text) => String(text), null);
    assert.equal(fs.readFileSync(fresh, "utf8"), "undefined");
  });

  test("a change made while it works is not lost: it goes by the file as it is then", () => {
    const h = home("one");
    let calls = 0;
    changeFile(h.file, (text) => {
      if (!calls++) fs.writeFileSync(h.file, "other");
      return `${text}+`;
    });
    assert.deepEqual([fs.readFileSync(h.file, "utf8"), calls], ["other+", 2]);
  });

  test("backs off and stops after the retry window when the file keeps changing underneath (#401)", (t) => {
    const h = home("secret-0");
    let now = 1_000;
    const waits = [];
    t.mock.method(performance, "now", () => now);
    t.mock.method(Atomics, "wait", (_arr, _idx, _val, ms) => {
      waits.push(ms);
      now += 600;
      return "timed-out";
    });
    let calls = 0;
    assert.throws(
      () =>
        changeFile(h.file, (text) => {
          fs.writeFileSync(h.file, `secret-${++calls}`);
          return `${text}+`;
        }),
      (err) => err instanceof Error && err.message.includes(h.file) && err.message.includes("kept changing") && !err.message.includes("secret-"),
    );
    assert.equal(calls, 3);
    assert.equal(waits.length, 3);
    assert.ok(waits.every((ms) => ms >= 1 && ms <= 40));
    assert.equal(fs.readFileSync(h.file, "utf8"), "secret-3");
  });
});

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkServer, cutAt, mcpToolName, serverEnv, serverHash, toOutput } from "@pure-agent/mcp";

describe("declarations", () => {
  test("checkServer: names, transports, keys and value types", () => {
    assert.deepEqual(checkServer("github", { command: "npx", args: ["-y", "server"] }), []);
    assert.deepEqual(checkServer("docs", { url: "https://example.test/mcp", headers: { A: "b" }, timeouts: { callSec: 60 } }), []);
    for (const type of ["http", "streamable-http", "streamableHttp"])
      assert.deepEqual(checkServer("docs", { type, url: "https://example.test/mcp" }), []);
    const bad = checkServer("a__b", { command: "x", url: "http://y", args: "z", extra: 1, type: "sse", protocol: "2024" });
    assert.equal(bad.length, 6);
    assert.match(
      bad.join("\n"),
      /server name "a__b"[\s\S]*unknown key "extra"[\s\S]*SSE is not[\s\S]*either "command"[\s\S]*"args"[\s\S]*"protocol"/,
    );
    assert.deepEqual(checkServer("web", { command: "c", askInPlan: ["open"] }), []);
    for (const askInPlan of ["open", true, [1]])
      assert.match(checkServer("web", { command: "c", askInPlan }).join(), /"askInPlan" must be a list of tool names/);
    assert.match(checkServer("ok", null).join(), /expected an object/);
    assert.equal(checkServer("x".repeat(33), { command: "c" }).length, 1);
    assert.equal(checkServer("trailing_", { command: "c" }).length, 1);
    assert.deepEqual(checkServer("env", { command: "c", env: { A_1: "x=y", "ProgramFiles(x86)": "" } }), []);
    for (const name of ["A=B", "=C:", "A\0B", ""]) assert.match(checkServer("env", { command: "c", env: { [name]: "v" } }).join(), /a name in "env"/);
  });

  test("mcpToolName: sanitized; over 64 or taken, cut with a stable hash", () => {
    assert.equal(mcpToolName("gh", "create_issue"), "mcp__gh__create_issue");
    assert.equal(mcpToolName("gh", "a.b c"), "mcp__gh__a_b_c");
    const long = mcpToolName("server", "t".repeat(80));
    assert.equal(long.length, 64);
    assert.match(long, /^mcp__server__t+_[0-9a-f]{8}$/);
    assert.equal(mcpToolName("server", "t".repeat(80)), long, "stable");
    const taken = mcpToolName("gh", "a_b", new Set(["mcp__gh__a_b"]));
    assert.match(taken, /^mcp__gh__a_b_[0-9a-f]{8}$/);
  });

  test("serverHash ignores key order; any edit changes it", () => {
    assert.equal(serverHash("s", { command: "a", args: ["1"] }), serverHash("s", { args: ["1"], command: "a" }));
    assert.notEqual(serverHash("s", { command: "a", args: ["1"] }), serverHash("s", { command: "a", args: ["2"] }));
    assert.notEqual(serverHash("s", { command: "a" }), serverHash("t", { command: "a" }));
  });

  test("serverEnv: secrets are not inherited; a project server may not set execution-altering variables", () => {
    const base = { PATH: "/bin", HOME: "/h", GITHUB_TOKEN: "t", OPENAI_API_KEY: "k", AWS_SECRET_ACCESS_KEY: "s", LANG: "C" };
    const user = serverEnv({ GITHUB_TOKEN: "mine", NODE_OPTIONS: "--x" }, "user", base);
    assert.deepEqual(user.env, { PATH: "/bin", HOME: "/h", LANG: "C", GITHUB_TOKEN: "mine", NODE_OPTIONS: "--x" });
    assert.deepEqual(user.dropped, []);
    const project = serverEnv({ NODE_OPTIONS: "--x", path: "/evil", FOO: "1" }, "project", base);
    assert.deepEqual(project.env, { PATH: "/bin", HOME: "/h", LANG: "C", FOO: "1" });
    assert.deepEqual(project.dropped, ["NODE_OPTIONS", "path"]);
    assert.deepEqual(serverEnv({ "A=B": "1", C: "2" }, "user", {}), { env: { C: "2" }, dropped: ["A=B"] });
    assert.deepEqual(serverEnv({ SystemRoot: "x", windir: "x", ComSpec: "x" }, "project", {}), {
      env: {},
      dropped: ["SystemRoot", "windir", "ComSpec"],
    });
  });
});

describe("toOutput()", () => {
  test("text joins; structured content when there is no content; an error result throws its text", async () => {
    assert.equal(
      await toOutput({
        content: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
      }),
      "a\nb",
    );
    assert.equal(await toOutput({ content: [], structuredContent: { n: 1 } }), '{\n  "n": 1\n}');
    await assert.rejects(toOutput({ content: [{ type: "text", text: "bad" }], isError: true }), { name: "Error", message: "bad" });
    assert.equal(
      await toOutput({
        content: [
          { type: "resource_link", uri: "file:///a", name: "a" },
          { type: "resource", resource: { uri: "u", text: "body" } },
        ],
      }),
      "Resource: a <file:///a>\nResource <u>:\nbody",
    );
  });

  test("long text is cut, the rest spilled; at most four images", async () => {
    let spilled = "";
    const out = await toOutput({ content: [{ type: "text", text: "y".repeat(25_000) }] }, async (t) => {
      spilled = t;
      return "/tmp/out.txt";
    });
    assert.equal(spilled.length, 25_000);
    assert.match(out, /^y{20000}\n\[output cut: the first 20000 of 25000 characters; all of it is in \/tmp\/out\.txt\]$/);
    assert.match(await toOutput({ content: [{ type: "text", text: "y".repeat(20_001) }] }), /\[output cut: the first 20000 of 20001 characters\]$/);
    const img = { type: "image", data: "AA", mimeType: "image/png" };
    const many = await toOutput({ content: [img, img, img, img, img, img] });
    assert.equal(many.filter((b) => b.type === "image").length, 4);
    assert.equal(many.at(-1).text, "[images after the 4th not shown]");
    assert.equal(cutAt("a😀", 2), "a", "never splits a surrogate pair");
  });
});

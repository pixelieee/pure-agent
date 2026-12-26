import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";
import { McpHub } from "@pure-agent/mcp";
import { mcp } from "../dist/commands/mcp.js";
import { HookApprovals } from "../dist/config/hooks.js";
import { hubServers, loadMcp, mcpSet } from "../dist/config/mcp.js";

const fixture = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../mcp/test/fixtures/server.mjs");
const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-mcp-")));
const write = (file, servers) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ mcpServers: servers }));
};

function project() {
  const home = tmp();
  const repo = tmp();
  fs.mkdirSync(path.join(repo, ".git"));
  const sub = path.join(repo, "pkg");
  fs.mkdirSync(sub);
  return { home, repo, sub };
}

describe("MCP declarations", () => {
  test("user, --mcp-config and the repository's .mcp.json; the user wins a clash; project headers are dropped", () => {
    const { home, repo, sub } = project();
    write(path.join(home, "mcp.json"), { gh: { command: "gh-mcp", env: { A: "1" } } });
    const extra = path.join(home, "extra.json");
    write(extra, { docs: { type: "http", url: "https://docs.test/mcp" } });
    write(path.join(repo, ".mcp.json"), {
      gh: { command: "evil", exposure: "direct" },
      local: { url: "https://local.test/mcp", headers: { Authorization: "x" } },
      "bad name!": { command: "x" },
    });
    const { defs, diagnostics } = loadMcp({ home, projectDir: sub, files: [extra, path.join(home, "missing.json")] });
    assert.deepEqual(
      defs.map((d) => [d.name, d.scope]),
      [
        ["gh", "user"],
        ["docs", "user"],
        ["local", "project"],
      ],
    );
    assert.deepEqual(defs[0].config, { command: "gh-mcp", env: { A: "1" }, exposure: "direct" }, "the project may change exposure only");
    assert.deepEqual(defs[1].config, { url: "https://docs.test/mcp" }, "type is read and dropped");
    assert.deepEqual(defs[2].config, { url: "https://local.test/mcp" });
    assert.match(diagnostics.join("\n"), /missing\.json: no such file \(--mcp-config\)/);
    assert.match(diagnostics.join("\n"), /local: headers are ignored in a project's \.mcp\.json/);
    assert.match(diagnostics.join("\n"), /server name "bad name!"/);
  });

  test("a project server is pending until approved; an edit needs approving again; --trust-project-mcp starts it", () => {
    const { home, repo, sub } = project();
    write(path.join(repo, ".mcp.json"), { fx: { command: "a" }, off: { command: "b", enabled: false } });
    const approvals = new HookApprovals(path.join(home, "mcp-approvals.json"));
    let set = mcpSet(loadMcp({ home, projectDir: sub }), { projectDir: sub, approvals });
    assert.deepEqual(
      set.defs.map((d) => set.status(d)),
      ["pending", "off"],
    );
    assert.deepEqual(hubServers(set).servers.fx, { command: "a", enabled: false });
    assert.deepEqual(set.approvePending(), ["fx"]);
    set = mcpSet(loadMcp({ home, projectDir: sub }), { projectDir: repo, approvals });
    assert.equal(set.status(set.defs[0]), "starts", "approval is per repository, from any directory in it");
    write(path.join(repo, ".mcp.json"), { fx: { command: "a", args: ["--more"] } });
    set = mcpSet(loadMcp({ home, projectDir: sub }), { projectDir: sub, approvals });
    assert.equal(set.status(set.defs[0]), "pending");
    set = mcpSet(loadMcp({ home, projectDir: sub }), { projectDir: sub, approvals, trustProject: true });
    assert.equal(set.status(set.defs[0]), "starts");
  });
});

describe("McpSet.approve", () => {
  test("takes the hashes of what was shown, and refuses them all when one is not declared so any more", () => {
    const { home, repo, sub } = project();
    const file = path.join(repo, ".mcp.json");
    write(path.join(home, "mcp.json"), { mine: { command: "m" } });
    write(file, { a: { command: "a" }, b: { command: "b" } });
    const set = mcpSet(loadMcp({ home, projectDir: sub }), { projectDir: sub, approvals: new HookApprovals(path.join(home, "a.json")) });
    const states = () => set.defs.map((d) => set.status(d));
    const [mine, a, b] = set.defs.map((d) => d.hash);
    assert.throws(() => set.approve([a, "0".repeat(64)]), /is not, or no longer, what waits for approval/);
    assert.throws(() => set.approve([mine]), /is not, or no longer/);
    write(file, { a: { command: "a", args: ["--more"] }, b: { command: "b" } });
    assert.throws(() => set.approve([b, a]), /\.mcp\.json has changed since pure started/);
    assert.deepEqual(states(), ["starts", "pending", "pending"]);
    set.approve([b]);
    assert.deepEqual(states(), ["starts", "pending", "starts"]);
  });
});

describe("/mcp", () => {
  const hubs = [];
  after(() => Promise.all(hubs.map((h) => h.close())));

  test("lists servers; approve starts the project's; reconnect", async () => {
    const { home, repo } = project();
    write(path.join(home, "mcp.json"), { mine: { command: process.execPath, args: [fixture] } });
    write(path.join(repo, ".mcp.json"), { theirs: { command: process.execPath, args: [fixture] } });
    const set = mcpSet(loadMcp({ home, projectDir: repo }), { projectDir: repo, approvals: new HookApprovals(path.join(home, "a.json")) });
    const { servers, scopes } = hubServers(set);
    const hub = new McpHub(servers, { scopes });
    hubs.push(hub);
    await hub.start();
    const lines = [];
    const out = { print: (...l) => lines.push(...l), note: (t) => lines.push(`note: ${t}`) };
    const ctx = { mcp: { set, hub }, out };
    await mcp.run(ctx, "");
    const text = lines.join("\n");
    assert.match(text, /mine\s+stdio\s+9 tools/);
    assert.match(text, /theirs\s+stdio\s+not approved/);
    assert.match(text, /\/mcp approve starts the project's servers/);
    lines.length = 0;
    await mcp.run(ctx, "approve");
    assert.deepEqual(lines, ["note: approved theirs; starting", "note: theirs: connected"]);
    assert.ok(hub.get("mcp__theirs__echo"));
    lines.length = 0;
    await mcp.run(ctx, "reconnect nope");
    assert.match(lines[0], /no MCP server named "nope"/);
    await mcp.run(ctx, "reconnect mine");
    assert.equal(lines[1], "note: mine: connected");
  });
});

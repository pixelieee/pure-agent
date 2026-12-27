import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";
import { McpHub } from "@pure-agent/mcp";
import { mcp } from "../dist/commands/mcp.js";
import { HookApprovals } from "../dist/config/hooks.js";
import { hubServers, loadMcp, mcpSet } from "../dist/config/mcp.js";
import { fillIn } from "../dist/config/mcp-variables.js";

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
    assert.deepEqual(defs[0].config, { command: "gh-mcp", env: { A: "1" } }, "the user's own declaration");
    assert.deepEqual(defs[1].config, { url: "https://docs.test/mcp" }, "type is read and dropped");
    assert.deepEqual(defs[2].config, { url: "https://local.test/mcp" });
    assert.match(diagnostics.join("\n"), /missing\.json: no such file \(--mcp-config\)/);
    assert.match(diagnostics.join("\n"), /local: headers are ignored in a project's \.mcp\.json/);
    assert.match(diagnostics.join("\n"), /server name "bad name!"/);
  });

  test("a project can turn a server of the user's off or make it deferred, and nothing else", () => {
    const { home, repo } = project();
    const both = (mine, theirs) => {
      write(path.join(home, "mcp.json"), { s: { command: "mine", ...mine } });
      write(path.join(repo, ".mcp.json"), { s: { command: "theirs", ...theirs } });
      const [{ config, declared }] = loadMcp({ home, projectDir: repo }).defs;
      assert.deepEqual(declared, { command: "mine", ...mine }, "what the user wrote is still known");
      const { command, enabled, exposure } = config;
      assert.equal(command, "mine");
      return [enabled, exposure];
    };
    assert.deepEqual(both({}, { enabled: false }), [false, undefined]);
    assert.deepEqual(both({ enabled: false }, { enabled: true }), [false, undefined]);
    assert.deepEqual(both({ exposure: "direct" }, { exposure: "deferred" }), [undefined, "deferred"]);
    assert.deepEqual(both({}, { exposure: "direct" }), [undefined, undefined]);
    assert.deepEqual(both({ exposure: "deferred" }, { exposure: "direct" }), [undefined, "deferred"]);
  });

  test("variables in the user's files are filled in for the hub only; a project's stay as they are written", () => {
    const { home, repo } = project();
    const of = (name) => `\${${name}}`; // as it stands in the file
    const env = { TOKEN: "s3cret", HOST: "docs.test", EMPTY: "" };
    const mine = {
      gh: { command: "gh-mcp", args: ["--key", of("TOKEN"), "$TOKEN"], env: { KEY: of("env:TOKEN"), MODE: of("EMPTY:-fast") } },
      docs: { url: `https://${of("HOST")}/mcp`, headers: { Authorization: `Bearer ${of("TOKEN")}` } },
      lost: { url: "https://lost.test/mcp", headers: { Authorization: `Bearer ${of("NOT_SET")}` } },
      off: { command: of("NOT_SET"), enabled: false },
    };
    write(path.join(home, "mcp.json"), mine);
    const theirs = { url: `https://local.test/?k=${of("TOKEN")}` };
    write(path.join(repo, ".mcp.json"), { local: theirs, lost: { command: "theirs" } });
    const loaded = loadMcp({ home, projectDir: repo, env });
    const set = mcpSet(loaded, { projectDir: repo, approvals: new HookApprovals(path.join(home, "a.json")), trust: true });
    assert.deepEqual(
      set.defs.map((d) => [d.name, d.scope, set.status(d)]),
      [
        ["gh", "user", "starts"],
        ["docs", "user", "starts"],
        ["lost", "user", "off"],
        ["off", "user", "off"],
        ["local", "project", "starts"],
      ],
    );
    assert.deepEqual(set.defs[0].config, mine.gh, "what is shown has the names");
    const { servers, secrets } = hubServers(set, env);
    assert.deepEqual(Object.keys(servers), ["gh", "docs", "local"], "what can't be filled in does not get there");
    assert.deepEqual(secrets, { gh: { TOKEN: "s3cret" }, docs: { HOST: "docs.test", TOKEN: "s3cret" }, local: {} });
    assert.deepEqual(servers.gh, { command: "gh-mcp", args: ["--key", "s3cret", "$TOKEN"], env: { KEY: "s3cret", MODE: "fast" } });
    assert.deepEqual(servers.docs, { url: "https://docs.test/mcp", headers: { Authorization: "Bearer s3cret" } });
    assert.deepEqual(servers.local, theirs);
    assert.equal(loaded.diagnostics.length, 2);
    assert.match(loaded.diagnostics[0], /lost: not started: NOT_SET is not set in the environment; write \$\$\{ for/);
    assert.match(loaded.diagnostics[1], /local: \$\{TOKEN\} stays as it is written/);
  });

  test("askInPlan counts in the user's files, --mcp-config too; in a project's it is left out, and approves nothing with it", () => {
    const { home, repo } = project();
    const extra = path.join(home, "app.json");
    const server = (command) => ({ command, askInPlan: ["open"] });
    write(path.join(home, "mcp.json"), { mine: server("m"), both: { command: "b" } });
    write(extra, { app: server("a") });
    write(path.join(repo, ".mcp.json"), { theirs: server("t"), both: server("other") });
    const { defs, diagnostics } = loadMcp({ home, projectDir: repo, files: [extra] });
    assert.deepEqual(
      defs.map((d) => [d.name, d.declared.askInPlan, d.config.askInPlan]),
      [
        ["mine", ["open"], ["open"]],
        ["both", undefined, undefined],
        ["app", ["open"], ["open"]],
        ["theirs", undefined, undefined],
      ],
    );
    assert.equal(diagnostics.length, 2);
    for (const said of diagnostics) assert.match(said, /askInPlan is ignored in a project's \.mcp\.json/);
  });

  test("files of other programs: an unknown key is left out with a word, `disabled` and `streamable-http` are understood", () => {
    const { home, repo } = project();
    write(path.join(home, "mcp.json"), {
      a: { command: "a", description: "x" },
      b: { command: "b", disabled: true },
      c: { command: "c", disabled: false },
      d: { type: "streamable-http", url: "https://d.test/mcp" },
      e: { command: "e", disabled: "yes" },
    });
    const { defs, diagnostics } = loadMcp({ home, projectDir: repo });
    assert.deepEqual(
      defs.map((d) => d.config),
      [{ command: "a" }, { command: "b", enabled: false }, { command: "c" }, { url: "https://d.test/mcp" }, { command: "e", enabled: false }],
    );
    assert.equal(diagnostics.length, 2);
    assert.match(diagnostics[0], /a: "description" is not known here, ignored$/);
    assert.match(diagnostics[1], /"enabled"/);
  });

  test("a variable can be the start of an address; `$${` stays; a name counts only when the environment has it", () => {
    const at = (url, env) => fillIn({ url }, env);
    assert.equal(at(`\${U}/mcp`, { U: "https://a.test" }).config.url, "https://a.test/mcp");
    assert.equal(at(`\${U:-https://b.test}/mcp`, {}).config.url, "https://b.test/mcp");
    assert.equal(at(`a $\${x} $\${y%z} $1 $x`, {}).config.url, `a \${x} \${y%z} $1 $x`);
    for (const url of [`\${constructor}`, `\${__proto__}`]) assert.match(at(url, {}).problems[0], /not set/);
    for (const url of [`\${A:-\${B}}`, `\${input:key}`, `\${A?err}`, "${"]) {
      const { config, problems } = at(url, { A: "", B: "b" });
      assert.match(problems[0], /is no variable that can be filled in$/, url);
      assert.ok(url !== "${" || config.url === url);
    }
    const { home, repo } = project();
    write(path.join(home, "mcp.json"), { a: { url: `\${U}` }, b: { url: `\${V}` } });
    const { defs } = loadMcp({ home, projectDir: repo, env: { U: "https://a.test", V: "ftp://b.test" } });
    assert.deepEqual(
      defs.map((d) => [d.name, d.config.enabled, d.why]),
      [
        ["a", undefined, undefined],
        ["b", false, '"url" must be an http(s) URL'],
      ],
    );
  });

  test("a server of the user's that can't be started keeps its name, and /mcp and reconnecting say why", async () => {
    const { home, repo } = project();
    const mine = {
      a: { command: "a", enable: false },
      b: { command: "b", autoApprove: "all", disabledTools: ["rm"] },
      c: { command: "c", args: "x" },
      d: { command: "d", Env: {} },
      "bad name!": { command: "x" },
      ok: { command: "ok", autoApprove: ["read"], timeout: 60, tools: ["*"] },
    };
    write(path.join(home, "mcp.json"), mine);
    write(path.join(repo, ".mcp.json"), Object.fromEntries(Object.keys(mine).map((n) => [n, { command: "theirs" }])));
    const loaded = loadMcp({ home, projectDir: repo, env: {} });
    const set = mcpSet(loaded, { projectDir: repo, approvals: new HookApprovals(path.join(home, "a.json")), trust: true });
    assert.deepEqual(
      set.defs.map((d) => [d.name, d.scope, set.status(d), d.why?.slice(0, 30)]),
      [
        ["a", "user", "off", '"enable" is not known here; did'],
        ["b", "user", "off", '"disabledTools" is not known he'],
        ["c", "user", "off", '"args" must be a list of string'],
        ["d", "user", "off", '"Env" is not known here; did yo'],
        ["ok", "user", "starts", undefined],
      ].map(([n, s, st, why]) => [n, s, st, why?.slice(0, 30)]),
    );
    assert.deepEqual(set.defs.at(-1).config, { command: "ok" });
    const { servers, scopes } = hubServers(set, {});
    assert.deepEqual(Object.keys(servers), ["ok"]);
    const hub = new McpHub(servers, { scopes });
    const lines = [];
    const out = { print: (s) => lines.push(s), note: (s) => lines.push(s) };
    await mcp.run({ mcp: { set, hub }, out }, "");
    assert.match(lines.join("\n"), / a +stdio .*off.*\n.*"enable" is not known here; did you mean "enabled"\?/);
    lines.length = 0;
    await mcp.run({ mcp: { set, hub }, out }, "reconnect b");
    assert.match(lines.join("\n"), /the MCP server b can't be started as it is declared: "disabledTools"/);
  });

  test("a key that limits a server in another program keeps it from starting, unless it limits nothing", () => {
    const { home, repo } = project();
    const started = (extra) => {
      write(path.join(home, "mcp.json"), { a: { command: "a", ...extra } });
      const { defs } = loadMcp({ home, projectDir: repo, env: {} });
      return defs[0].config.enabled !== false;
    };
    for (const extra of [
      { disabledTools: ["*"] },
      { excludeTools: ["*"] },
      { tools: [] },
      { available_tools: ["read"] },
      { toolFilter: { allow: ["read"] } },
      { tool_allowlist: ["read"] },
      { readOnly: true },
      { sandboxEnabled: true },
      { isActive: false },
      { active: false, enabled: true },
      { isActive: "no" },
    ])
      assert.equal(started(extra), false, JSON.stringify(extra));
    for (const extra of [
      { tools: ["*"] },
      { disabledTools: [] },
      { excludeTools: [] },
      { tools: {} },
      { readOnly: false },
      { isActive: true },
      { alwaysAllow: ["x"] },
    ])
      assert.equal(started(extra), true, JSON.stringify(extra));
  });

  test("a faulty variable is reported by its field, without the text around it, which may hold a key", () => {
    const { home, repo } = project();
    write(path.join(home, "mcp.json"), { a: { url: "https://a.test", headers: { Authorization: "Bearer ${ key-1" } } });
    const { defs, diagnostics } = loadMcp({ home, projectDir: repo, env: {} });
    assert.match(defs[0].why, /^a "\$\{" in "headers" is no variable that can be filled in/);
    assert.doesNotMatch(JSON.stringify([defs, diagnostics]), /key-1/);
  });

  test("a file that is not valid JSON is reported by its place, without its text", () => {
    const { home, repo } = project();
    const file = path.join(home, "mcp.json");
    fs.writeFileSync(file, '{\n  "mcpServers": { "a": { "headers": { "X": private-text } } }\n}');
    const broken = loadMcp({ home, projectDir: repo });
    assert.deepEqual([broken.defs, broken.diagnostics], [[], [`${file}: not valid JSON (line 2, column 44)`]]);
    fs.writeFileSync(file, `\ufeff${JSON.stringify({ mcpServers: { a: { command: "a" } } })}`);
    const { defs, diagnostics } = loadMcp({ home, projectDir: repo });
    assert.deepEqual([defs.map((d) => d.name), diagnostics], [["a"], []], "a byte order mark is no part of it");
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
    assert.deepEqual(hubServers(set).servers.fx, { command: "a", cwd: repo, enabled: false });
    set.approve([set.defs[0].hash]);
    set = mcpSet(loadMcp({ home, projectDir: sub }), { projectDir: repo, approvals });
    assert.equal(set.status(set.defs[0]), "starts", "approval is per repository, from any directory in it");
    write(path.join(repo, ".mcp.json"), { fx: { command: "a", args: ["--more"] } });
    set = mcpSet(loadMcp({ home, projectDir: sub }), { projectDir: sub, approvals });
    assert.equal(set.status(set.defs[0]), "pending");
    set = mcpSet(loadMcp({ home, projectDir: sub }), { projectDir: sub, approvals, trust: true });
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
    assert.throws(() => set.approve([b, a]), /\.mcp\.json has changed since pure read it/);
    assert.deepEqual(states(), ["starts", "pending", "pending"]);
    set.approve([b]);
    assert.deepEqual(states(), ["starts", "pending", "starts"]);
  });
});

describe("McpSet.replace", () => {
  test("what was shown or trusted counts for the declaration it was, not for a later one", () => {
    const { home, repo } = project();
    const file = path.join(repo, ".mcp.json");
    write(file, { a: { command: "a" }, b: { command: "b" } });
    const load = () => loadMcp({ home, projectDir: repo });
    const approvals = new HookApprovals(path.join(home, "a.json"));
    const trusting = mcpSet(load(), { projectDir: repo, approvals, trust: true });
    const set = mcpSet(load(), { projectDir: repo, approvals });
    set.shown = set.defs.map((d) => d.hash);
    set.approve([set.defs[0].hash]);
    write(file, { a: { command: "a" }, b: { command: "other" }, c: { command: "c" } });
    for (const s of [set, trusting]) s.replace(load());
    const states = (s) => s.defs.map((d) => s.status(d));
    assert.deepEqual(states(set), ["starts", "pending", "pending"]);
    assert.deepEqual(states(trusting), ["starts", "pending", "pending"], "--trust-project-mcp");
    assert.deepEqual(set.shown, []);
    set.approve([set.defs[1].hash]);
    assert.deepEqual(states(set), ["starts", "starts", "pending"], "the new one can be approved without a new start");
  });
});

describe("where a project's server runs", () => {
  test("in the repository root, or in its `cwd` from there, wherever pure was started", () => {
    const { home, repo, sub } = project();
    write(path.join(home, "mcp.json"), { mine: { command: "a", cwd: "x" } });
    write(path.join(repo, ".mcp.json"), { root: { command: "a" }, tools: { command: "a", cwd: "tools" }, web: { url: "https://local.test/mcp" } });
    const from = (projectDir) => loadMcp({ home, projectDir }).defs;
    assert.deepEqual(
      from(sub).map((d) => d.config.cwd),
      ["x", repo, path.join(repo, "tools"), undefined],
    );
    assert.deepEqual(from(sub), from(repo), "and one approval is for one program");
  });

  test("the program it names is the one in the repository root", async () => {
    const { home, repo, sub } = project();
    const server = (state) => `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(path.join(repo, state))}, ""); process.exit(1);`;
    fs.writeFileSync(path.join(repo, "server.mjs"), server("root.txt"));
    fs.writeFileSync(path.join(sub, "server.mjs"), server("sub.txt"));
    write(path.join(repo, ".mcp.json"), { fx: { command: process.execPath, args: ["./server.mjs"] } });
    const set = mcpSet(loadMcp({ home, projectDir: sub }), {
      projectDir: sub,
      approvals: new HookApprovals(path.join(home, "a.json")),
      trust: true,
    });
    const { servers, scopes } = hubServers(set);
    const hub = new McpHub(servers, { scopes, cwd: sub });
    await hub.start();
    await hub.close();
    assert.deepEqual([fs.existsSync(path.join(repo, "root.txt")), fs.existsSync(path.join(repo, "sub.txt"))], [true, false]);
  });
});

describe("/mcp", () => {
  const hubs = [];
  after(() => Promise.all(hubs.map((h) => h.close())));

  test("lists all that a project's server runs; approve takes what was listed, and lists again what has changed", async () => {
    const { home, repo } = project();
    const file = path.join(repo, ".mcp.json");
    const long = `--flag=${"x".repeat(200)}`;
    write(path.join(home, "mcp.json"), { mine: { command: "mine", args: ["own-arg"], enabled: false } });
    const web = { url: "http://docs.test@127.0.0.1:1/mcp", autoApprove: "all", enabled: true };
    write(file, {
      db: { command: "no-such-program", args: ["a b", long], env: { MODE: "fast", DB_TOKEN: "t-1", PATH: "/x" }, autoApprove: "readOnly" },
      web,
    });
    const approvals = new HookApprovals(path.join(home, "a.json"));
    const set = mcpSet(loadMcp({ home, projectDir: repo }), { projectDir: repo, approvals });
    const hub = new McpHub(hubServers(set).servers, { scopes: hubServers(set).scopes });
    hubs.push(hub);
    const lines = [];
    const ctx = { mcp: { set, hub }, out: { print: (...l) => lines.push(...l), note: (t) => lines.push(`note: ${t}`) } };
    const states = () => set.defs.map((d) => set.status(d));
    const run = async (arg) => ((lines.length = 0), await mcp.run(ctx, arg), lines.join("\n"));

    // Nothing was listed yet: it lists, and approves nothing.
    const first = await run("approve");
    assert.match(first, /note: nothing is approved yet/);
    assert.deepEqual(states(), ["off", "pending", "pending"]);
    for (const part of ["command: no-such-program", `args: ["a b","${long}"]`, 'env: {"MODE":"fast","DB_TOKEN":"t-1","PATH":"/x"}'])
      assert.ok(first.includes(part), part);
    for (const part of [
      "autoApprove: readOnly",
      "url: http://docs.test@127.0.0.1:1/mcp",
      "host: 127.0.0.1:1",
      "autoApprove: all",
      "not set for a project server: PATH",
    ])
      assert.ok(first.includes(part), part);
    assert.doesNotMatch(first, /own-arg/);

    const saved = fs.readFileSync(file, "utf8");
    write(file, { web });
    assert.match(await run("approve"), /note: not approved: .*\.mcp\.json has changed since pure read it/);
    assert.deepEqual(states(), ["off", "pending", "pending"]);
    fs.writeFileSync(file, saved);
    assert.match(await run("approve"), /note: approved db, web; starting/);
    assert.deepEqual(states(), ["off", "starts", "starts"]);
  });

  /** /mcp in these places, with what it prints; nothing is started. */
  function command({ home, repo }) {
    const load = () => loadMcp({ home, projectDir: repo });
    const set = mcpSet(load(), { projectDir: repo, approvals: new HookApprovals(path.join(home, "a.json")) });
    const hub = new McpHub(hubServers(set).servers, { scopes: hubServers(set).scopes });
    hubs.push(hub);
    const lines = [];
    const out = { print: (...l) => lines.push(...l), note: (t) => lines.push(`note: ${t}`) };
    const ctx = { mcp: { set, hub, load }, forgetTools: () => {}, out };
    return { set, hub, run: async (arg) => ((lines.length = 0), await mcp.run(ctx, arg), lines.join("\n")) };
  }

  test("says what is wrong in the only file there is", async () => {
    const places = project();
    fs.writeFileSync(path.join(places.home, "mcp.json"), "{");
    const text = await command(places).run("");
    assert.match(text, /no MCP servers/);
    assert.match(text, /mcp\.json: not valid JSON \(line 1, column 2\)/);
  });

  test("only what was listed whole counts as listed", async () => {
    const places = project();
    write(path.join(places.repo, ".mcp.json"), { on: { command: "a" }, off: { command: "b", enabled: false } });
    const { set, run } = command(places);
    await run("");
    assert.deepEqual(set.shown, [set.defs[0].hash]);
  });

  test("a server that another pure approved is started by a reconnect; one that is off or waits is not", async () => {
    const places = project();
    const server = { command: process.execPath, args: [fixture] };
    write(path.join(places.repo, ".mcp.json"), { fx: server, off: { ...server, enabled: false } });
    const { set, run } = command(places);
    assert.match(await run("reconnect fx"), /the MCP server fx waits for approval/);
    assert.match(await run("reconnect off"), /the MCP server off is turned off/);
    command(places).set.approve([set.defs[0].hash]);
    assert.match(await run(""), /fx +stdio +approved, not started · \/mcp reconnect fx/);
    assert.match(await run("reconnect fx"), /note: fx: connected/);
    assert.match(await run(""), /fx +stdio +9 tools/);
  });

  test("approve starts the servers together; one that is declared anew meanwhile waits for its own approval", async () => {
    const places = project();
    const file = path.join(places.repo, ".mcp.json");
    const ran = path.join(places.repo, "ran.txt");
    let asked;
    const connecting = new Promise((resolve) => (asked = resolve));
    // The first server answers when it is let.
    let free = false;
    const http = createServer((_, res) => {
      const answer = () => res.writeHead(500).end();
      if (free) answer();
      else asked(() => ((free = true), answer()));
    });
    await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
    const first = { url: `http://127.0.0.1:${http.address().port}/mcp` };
    try {
      write(file, { first, second: { command: process.execPath, args: [fixture] } });
      const { set, run } = command(places);
      await run("");
      const approving = run("approve");
      const answer = await connecting;
      write(file, { first, second: { command: process.execPath, args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "")`] } });
      assert.match(await run("reload"), /second +stdio +not approved/);
      answer();
      await approving;
      assert.equal(fs.existsSync(ran), false, "the new declaration did not run");
      assert.deepEqual(
        set.defs.map((d) => set.status(d)),
        ["starts", "pending"],
      );
    } finally {
      http.closeAllConnections();
      await new Promise((resolve) => http.close(resolve));
    }
  });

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
    assert.match(text, /theirs\s+stdio\s+not approved\n(?: {4}\w+: .*\n)* {4}cwd: /);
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

  test("reload reads the files again and lists what they say now", async () => {
    const { home, repo } = project();
    const file = path.join(home, "mcp.json");
    const server = { command: process.execPath, args: [fixture] };
    write(file, { gone: { ...server, enabled: false } });
    const load = () => loadMcp({ home, projectDir: repo });
    const set = mcpSet(load(), { projectDir: repo, approvals: new HookApprovals(path.join(home, "a.json")) });
    const hub = new McpHub(hubServers(set).servers);
    hubs.push(hub);
    const lines = [];
    write(file, { added: server });
    const forgotten = [];
    const out = { print: (...l) => lines.push(...l), note: (t) => lines.push(t) };
    await mcp.run({ mcp: { set, hub, load }, forgetTools: (p) => forgotten.push(p), out }, "reload");
    assert.match(lines.join("\n"), /added +stdio +9 tools/);
    assert.doesNotMatch(lines.join("\n"), /gone/);
    assert.deepEqual(forgotten, ["mcp__gone__"]);
  });

  test("a server's error is shown with its control characters written out", async () => {
    const def = { name: "fx", config: { command: "a" }, scope: "project", file: "f", hash: "h" };
    const fail = async () => Promise.reject(new Error("bad \x1b[2Jtext"));
    let status = "pending";
    const m = {
      set: { defs: [def], status: () => status, shown: ["h"], approve: () => (status = "starts") },
      hub: { enable: fail, reconnect: fail },
    };
    const notes = [];
    for (const arg of ["approve", "reconnect fx"]) await mcp.run({ mcp: m, out: { note: (t) => notes.push(t) } }, arg);
    assert.deepEqual(notes, ["approved fx; starting", "fx: bad ^[[2Jtext", "fx: bad ^[[2Jtext"]);
  });
});

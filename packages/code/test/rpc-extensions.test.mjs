// What the agent is given besides its tools, over --rpc (modes/rpc-extensions.ts): instruction files, skills,
// hooks and MCP servers.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { defaultHookShell } from "@pure-agent/core";
import { api, client, root, tmp } from "./cli-harness.mjs";

const write = (file, text) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text), file);
/** A home, pure's own and the user's, and a repository to work in. */
const place = () => {
  const [home, cwd] = [tmp(), tmp()];
  fs.mkdirSync(path.join(cwd, ".git"));
  const user = tmp();
  return { home, cwd, env: { PURE_HOME: home, HOME: user, USERPROFILE: user } };
};

describe("--rpc instructions", () => {
  test("the files as the next task has them, before the first and after an edit, and the skipped ones", async () => {
    const { home, cwd, env } = place();
    const mine = write(path.join(home, "AGENTS.md"), "mine\n");
    const theirs = write(path.join(cwd, "AGENTS.md"), "x".repeat(40_000));
    const shadowed = write(path.join(cwd, "CLAUDE.md"), "other");
    const c = await client(["-C", cwd], env);
    const over = { path: mine, reason: "budget", bytes: 5 };
    assert.deepEqual(await c.ask({ type: "instructions" }), {
      type: "instructions",
      off: false,
      files: [{ path: theirs, source: "project", bytes: 40_000, truncated: true }],
      skipped: [{ path: shadowed, reason: "shadowed" }, over],
      req: 1,
    });
    fs.writeFileSync(theirs, "short");
    const { files, skipped } = await c.ask({ type: "instructions" });
    assert.deepEqual(files, [
      { path: mine, source: "user", bytes: 5 },
      { path: theirs, source: "project", bytes: 5 },
    ]);
    assert.deepEqual(skipped, [{ path: shadowed, reason: "shadowed" }]);
    await c.close();
  });

  test("off with --no-context-files", async () => {
    const { home, cwd, env } = place();
    write(path.join(home, "AGENTS.md"), "mine");
    const c = await client(["-C", cwd, "--no-context-files"], env);
    const { off, files, skipped } = await c.ask({ type: "instructions" });
    assert.deepEqual([off, files, skipped], [true, [], []]);
    await c.close();
  });
});

describe("--rpc memory", () => {
  test("both files with level, path, text and size, and what the model gets of them", async () => {
    const { home, cwd, env } = place();
    const mine = write(path.join(home, "memory.md"), "fact\n".repeat(1000));
    const c = await client(["-C", cwd], env);
    const { files, ...rest } = await c.ask({ type: "memory" });
    assert.deepEqual(rest, { type: "memory", off: false, limit: 4096, suggestions: [], saved: [], req: 1 });
    const [one, two] = files;
    assert.deepEqual([one.level, one.path, one.text.length, one.bytes, one.given], ["global", mine, 5000, 5000, 4095]);
    assert.match(one.problem, /^is over 4,096 bytes/);
    assert.equal(path.dirname(path.dirname(two.path)), path.join(home, "projects"));
    assert.deepEqual({ ...two, path: "" }, { level: "project", path: "", text: "", bytes: 0, given: 0 });
    assert.deepEqual((await c.ask({ type: "instructions" })).files, [], "memory is no instruction file");
    await c.close();
  });

  test("remember adds a line to a file, forget takes it out again, and a line that can't be saved is an error", async () => {
    const { home, cwd, env } = place();
    const c = await client(["-C", cwd], env);
    const texts = ({ files }) => files.map((f) => f.text);
    const one = await c.ask({ type: "remember", text: "port 4000" });
    assert.equal(one.type, "memory");
    assert.equal(one.added.level, "project");
    assert.match(one.added.line, /^- \d{4}-\d\d-\d\d: port 4000$/);
    assert.deepEqual(texts(one), ["", `${one.added.line}\n`]);
    const two = await c.ask({ type: "remember", text: "short answers", level: "global" });
    assert.equal(fs.readFileSync(path.join(home, "memory.md"), "utf8"), `${two.added.line}\n`);
    const error = async (msg) => {
      const { type, message } = await c.ask(msg);
      assert.equal(type, "error");
      return message;
    };
    assert.match(await error({ type: "remember", text: "API_KEY=abc" }), /looks like a key/);
    assert.match(await error({ type: "remember", text: "x", level: "all" }), /"level" project or global/);
    assert.match(await error({ type: "remember", text: " " }), /non-empty string "text"/);
    const after = await c.ask({ type: "forget", ...one.added });
    assert.deepEqual(texts(after), [`${two.added.line}\n`, ""]);
    assert.match(await error({ type: "forget", ...one.added }), /has no such line/);
    assert.deepEqual(after.removed, { ...one.added, at: 0 });
    assert.deepEqual(texts(await c.ask({ type: "restore_memory", ...after.removed })), texts(two));
    assert.match(await error({ type: "restore_memory", ...one.added }), /needs "at"/);
    await c.close();
  });

  test("off with --no-context-files, and still listed", async () => {
    const { home, cwd, env } = place();
    write(path.join(home, "memory.md"), "fact\n");
    const c = await client(["-C", cwd, "--no-context-files"], env);
    const { off, files } = await c.ask({ type: "memory" });
    assert.deepEqual([off, files[0].text], [true, "fact\n"]);
    await c.close();
  });
});

const skill = (root, name, text) => path.dirname(write(path.join(root, "skills", name, "SKILL.md"), `---\nname: ${name}\n${text}\n---\nDo it.\n`));

describe("--rpc skills", () => {
  test("where each is from, who may use it, and what was skipped; reload finds new ones and tells the model", async () => {
    const { home, cwd, env } = place();
    const extra = tmp();
    write(path.join(home, "config.json"), JSON.stringify({ skills: { paths: [extra] } }));
    const agents = path.join(cwd, ".agents");
    const deploy = skill(agents, "deploy", "description: Ship it\ndisable-model-invocation: true");
    const mine = skill(home, "mine", "description: Mine\nuser-invocable: false");
    const other = skill(extra, "other", "description: Other");
    skill(home, "broken", "license: none");
    const c = await client(["-C", cwd], env);
    const one = await c.ask({ type: "skills" });
    const row = (name, description, source, dir, modelInvocable, userInvocable) => ({
      name,
      description,
      source,
      path: dir,
      modelInvocable,
      userInvocable,
      enabled: true,
    });
    assert.deepEqual(one.skills, [
      row("deploy", "Ship it", "project", deploy, false, true),
      row("mine", "Mine", "user", mine, true, false),
      row("other", "Other", "path", other, true, true),
    ]);
    assert.equal(one.loadable, true);
    assert.match(one.problems.join("\n"), /broken.*no description, skipped/);

    skill(agents, "later", "description: Came later");
    const names = async (msg) => (await c.ask({ type: "skills", ...msg })).skills.map((s) => s.name);
    assert.equal((await names({})).includes("later"), false);
    assert.equal((await names({ reload: true })).includes("later"), true);
    assert.equal((await names({})).includes("later"), true);
    const bodies = [];
    api.reply = (body) => (bodies.push(JSON.stringify(body)), { text: "ok" });
    await c.run("go");
    assert.match(bodies[0], /Came later/);
    assert.equal((await c.ask({ type: "skills", reload: "yes" })).message, '"reload" is true or false');
    await c.close();
  });
});

describe("--rpc enable_skill", () => {
  test("a skill that is turned off is listed, but neither the model nor the user has it, here and at the next start", async () => {
    const { home, cwd, env } = place();
    const file = write(path.join(home, "config.json"), JSON.stringify({ effort: "low", unknown: 1, skills: { paths: [] } }));
    skill(path.join(cwd, ".agents"), "deploy", "description: Ship it");
    skill(home, "notes", "description: Take notes");
    const bodies = [];
    api.reply = (body) => (bodies.push(JSON.stringify(body)), { text: "ok" });
    const enabled = (line) => Object.fromEntries(line.skills.map((s) => [s.name, s.enabled]));
    const enable = (c, name, on) => c.ask({ type: "enable_skill", name, enabled: on });

    let c = await client(["-C", cwd], env);
    assert.deepEqual(enabled(await enable(c, "deploy", false)), { deploy: false, notes: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { effort: "low", unknown: 1, skills: { paths: [], disabled: ["deploy"] } });
    c.send({ type: "prompt", content: "/skill:deploy now" });
    assert.match((await c.until((l) => l.type === "error")).message, /no skill named deploy/);
    assert.match((await enable(c, "nope", false)).message, /no skill named "nope"/);
    assert.match((await enable(c, "notes", "no")).message, /needs "enabled", true or false/);
    await c.close();

    c = await client(["-C", cwd], env);
    assert.deepEqual(enabled(await c.ask({ type: "skills" })), { deploy: false, notes: true });
    await c.run("go");
    assert.match(bodies.at(-1), /Take notes/);
    assert.doesNotMatch(bodies.at(-1), /Ship it/);
    await enable(c, "deploy", true);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).skills, { paths: [] });
    await c.run("again");
    assert.match(bodies.at(-1), /Ship it/, "the model hears of it");
    await c.close();
  });

  test("a project can't turn a skill of the user's off", async () => {
    const { home, cwd, env } = place();
    const extra = tmp();
    write(path.join(home, "config.json"), JSON.stringify({ skills: { paths: [extra] } }));
    write(path.join(cwd, ".pure", "config.json"), JSON.stringify({ skills: { disabled: ["notes"] } }));
    skill(extra, "notes", "description: Take notes");
    const c = await client(["-C", cwd], env);
    assert.equal((await c.ask({ type: "skills" })).skills[0].enabled, true);
    await c.close();
  });
});

describe("--rpc hooks", () => {
  test("--trust-hooks: what the client takes back does not run in a swarm's worker either", async () => {
    const [cwd, home] = [tmp(), tmp()];
    const [script, notes] = [path.join(home, "note.mjs"), path.join(home, "notes")];
    fs.writeFileSync(script, 'import fs from "node:fs"; fs.appendFileSync(process.argv[2], process.ppid + "\\n");');
    fs.mkdirSync(path.join(cwd, ".pure"));
    const command = [process.execPath, script, notes];
    fs.writeFileSync(
      path.join(cwd, ".pure", "config.json"),
      JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command }] }] } }),
    );
    let n = 0;
    let start = false;
    api.reply = ({ tools }) => {
      if (!start || !tools.some((t) => t.name === "stop")) return { text: "ok" };
      start = false;
      return { tool: { id: `l${++n}`, name: "agent", input: { name: `w${n}`, task: "look" } } };
    };
    const c = await client(["-C", cwd, "--swarm", "--trust-hooks"], { PURE_HOME: home });
    /** The processes that have run the hook, after a task with a worker. */
    const ran = async () => {
      start = true;
      c.send({ type: "prompt", content: "go" });
      await c.event("subagent_end");
      await c.until((l) => l.agent === "agent" && l.event?.type === "done");
      return new Set(fs.readFileSync(notes, "utf8").trim().split("\n")).size;
    };
    assert.equal(await ran(), 2, "the lead and its worker");
    const { hooks } = await c.ask({ type: "hooks" });
    assert.equal((await c.ask({ type: "revoke_hooks", ids: [hooks[0].id] })).hooks[0].status, "pending");
    assert.equal(await ran(), 2, "no other one");
    await c.close();
  });

  const command = [process.execPath, "check.mjs"];
  const settings = (more = {}) => JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command, timeout: 20, ...more }] }] } });

  test("a project's hook runs once the client approves what it was shown, and not when that has changed", async () => {
    const { home, cwd, env } = place();
    const file = write(path.join(cwd, ".pure", "config.json"), settings());
    const script = write(path.join(cwd, "check.mjs"), 'console.log("first")');
    const mine = write(path.join(home, "config.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "exit 0" }] }] } }));
    api.reply = () => ({ text: "ok" });
    const c = await client(["-C", cwd], env);
    const list = async () => (await c.ask({ type: "hooks" })).hooks;
    const approve = (...ids) => c.ask({ type: "approve_hooks", ids });
    /** Whether the hook ran in one task. */
    const ran = async () => {
      const from = c.seen.length;
      await c.run("go");
      return c.seen.slice(from).some((l) => l.event?.type === "hook" && l.event.event === "UserPromptSubmit");
    };

    const shell = defaultHookShell(); // on Windows: the one of a string command that names none
    const [{ id: ownId, ...own }, theirs] = await list();
    assert.deepEqual(own, {
      source: "user",
      file: mine,
      event: "Stop",
      command: "exit 0",
      ...(shell ? { defaultShell: shell } : {}),
      status: "runs",
    });
    assert.match((await approve(ownId)).message, /^not approved: /, "nothing to approve");
    const { id } = theirs;
    assert.match(id, /^[0-9a-f]{64}$/);
    const shown = { source: "project", file, event: "UserPromptSubmit", command, timeout: 20, scripts: [script] };
    assert.deepEqual(theirs, { ...shown, id, status: "pending" });
    assert.equal(await ran(), false);

    fs.writeFileSync(script, 'console.log("second")');
    assert.match((await approve(id)).message, /is not, or no longer, what waits for approval; list it again/);
    assert.equal((await list())[1].status, "pending");
    assert.equal(await ran(), false);

    const { id: again } = (await list())[1];
    assert.notEqual(again, id);
    fs.writeFileSync(file, settings({ timeout: 21 }));
    assert.match((await approve(again)).message, /config\.json has changed since pure read it; start pure again/);
    assert.equal(await ran(), false);

    fs.writeFileSync(file, settings());
    assert.equal((await approve(again)).hooks[1].status, "runs");
    assert.equal(await ran(), true);
    assert.equal((await c.ask({ type: "revoke_hooks", ids: [again] })).hooks[1].status, "pending");
    assert.equal(await ran(), false);
    for (const ids of [undefined, [], "x", [1]]) assert.match((await c.ask({ type: "approve_hooks", ids })).message, /needs a list "ids"/);
    await c.close();
  });
});

describe("--rpc mcp", () => {
  const args = [path.join(root, "packages/mcp/test/fixtures/server.mjs")];
  const server = { command: process.execPath, args };
  const declare = (file, mcpServers) => write(file, JSON.stringify({ mcpServers }));

  test("a project's server starts once the client approves what it was shown, which is all of its declaration", async () => {
    const { home, cwd, env } = place();
    const mine = declare(path.join(home, "mcp.json"), {
      mine: {
        command: "no-such-program",
        args: ["--fast", "${A_NAME}"],
        env: { A_KEY: "secret-1" },
        headers: { "X-Key": "secret-2" },
        type: "stdio",
      },
      bad: { command: "x", typo: "secret-3" },
    });
    const db = { ...server, env: { MODE: "fast", DB_TOKEN: "shown-3", NODE_OPTIONS: "--trace-exit" }, autoApprove: "all" };
    const web = { url: "https://me:shown-4@docs.test/mcp?key=shown-5" };
    const servers = { db, web, off: { command: "x", enabled: false } };
    const file = declare(path.join(cwd, ".mcp.json"), servers);
    const c = await client(["-C", cwd], { ...env, A_NAME: "secret-4" });
    const list = async () => Object.fromEntries((await c.ask({ type: "mcp" })).servers.map((s) => [s.name, s]));
    const approve = (...ids) => c.ask({ type: "approve_mcp", ids });

    await c.until((l) => l.type === "mcp_state" && l.name === "mine" && l.state === "failed");
    const one = await list();
    const { error, ...own } = one.mine;
    assert.deepEqual(own, {
      name: "mine",
      source: "user",
      file: mine,
      transport: "stdio",
      state: "failed",
      tools: [],
      declaration: { command: "no-such-program", args: ["--fast", "${A_NAME}"] },
      envNames: ["A_KEY"],
      headerNames: ["X-Key"],
    });
    const why = `"typo" is not known here; did you mean "type"?`;
    const all = await c.ask({ type: "mcp" });
    assert.deepEqual([all.file, all.problems], [mine, [`${mine}: bad: not started: ${why}`]]);
    assert.match(error, /no-such-program/);
    assert.deepEqual([one.bad.state, one.bad.error, one.bad.declaration], ["off", why, { command: "x" }]);
    const { id } = one.db;
    assert.match(id, /^[0-9a-f]{64}$/);
    assert.deepEqual(one.db, {
      name: "db",
      source: "project",
      file,
      transport: "stdio",
      state: "pending",
      tools: [],
      droppedEnv: ["NODE_OPTIONS"],
      id,
      declaration: { ...db, cwd },
    });
    assert.deepEqual([one.web.state, one.web.transport, one.web.declaration, one.web.host], ["pending", "http", web, "docs.test"]);
    assert.equal(one.off.state, "off");

    // Nothing but an approval of what was shown starts it.
    const message = async (msg) => (await c.ask(msg)).message;
    assert.equal(await message({ type: "reconnect_mcp", name: "db" }), "the MCP server db waits for approval");
    assert.match((await approve(id, "0".repeat(64))).message, /is not, or no longer, what waits for approval/);
    declare(file, { ...servers, db: { ...db, args: [...args, "--more"] } });
    assert.match((await approve(id)).message, /\.mcp\.json has changed since pure read it; reload the servers/);
    assert.deepEqual([(await list()).db.state, fs.existsSync(path.join(home, "mcp-approvals.json"))], ["pending", false]);

    declare(file, servers);
    const after = (await approve(id)).servers.find((s) => s.name === "db");
    assert.equal(after.state, "ready");
    assert.deepEqual(after.tools.slice(0, 2), ["echo", "big"]);
    assert.equal((await list()).web.state, "pending", "only the one that was named");

    const again = await c.ask({ type: "reconnect_mcp", name: "db" });
    assert.equal(again.servers.find((s) => s.name === "db").state, "ready");
    assert.equal(await message({ type: "reconnect_mcp", name: "off" }), "the MCP server off is turned off");
    assert.equal(await message({ type: "reconnect_mcp", name: "gone" }), 'no MCP server named "gone"');
    assert.match(await message({ type: "approve_mcp" }), /needs a list "ids"/);
    await c.close();
    assert.doesNotMatch(c.output(), /secret-/);

    const next = await client(["-C", cwd], env);
    await next.until((l) => l.type === "mcp_state" && l.name === "db" && l.state === "ready"); // the approval lasts
    await next.close();
  });

  test("a second approval of a server that still connects waits for it; a failed one is tried again at once", async () => {
    const { home, cwd, env } = place();
    const gate = path.join(cwd, "gate");
    // It answers nothing until the gate is there, and fails while there is "broken".
    const slow = [
      `import fs from "node:fs"; import { pathToFileURL } from "node:url";`,
      `if (fs.existsSync("broken")) { console.error(process.argv.at(-1)); process.exit(1); }`,
      `if (!fs.existsSync("gate")) await new Promise((ok) => { const w = fs.watch(".", () => fs.existsSync("gate") && (w.close(), ok())); if (fs.existsSync("gate")) w.close(), ok(); });`,
      `await import(pathToFileURL(${JSON.stringify(args[0])}));`,
    ].join("\n");
    const mine = write(path.join(cwd, "slow.mjs"), slow);
    declare(path.join(cwd, ".mcp.json"), { db: { command: process.execPath, args: [mine, "--key=secret-9"], protocol: "legacy" } });
    const c = await client(["-C", cwd], { ...env, PURE_HOME: home });
    const db = (line) => line.servers.find((s) => s.name === "db");
    const { id } = db(await c.ask({ type: "mcp" }));
    c.send({ type: "approve_mcp", ids: [id], req: "a" });
    c.send({ type: "approve_mcp", ids: [id], req: "b" });
    assert.equal(db(await c.ask({ type: "mcp" })).state, "connecting", "neither has answered yet");
    assert.deepEqual(
      c.seen.filter((l) => l.req === "a" || l.req === "b"),
      [],
    );
    fs.writeFileSync(gate, "");
    for (const l of [await c.until((l) => l.type === "mcp"), await c.until((l) => l.type === "mcp")]) assert.equal(db(l).state, "ready");
    await c.close();

    fs.writeFileSync(path.join(cwd, "broken"), "");
    const next = await client(["-C", cwd], { ...env, PURE_HOME: home });
    const failed = db(await next.ask({ type: "reconnect_mcp", name: "db" }));
    assert.equal(failed.state, "failed");
    assert.match(failed.error, /<args\[1\]>/);
    fs.rmSync(path.join(cwd, "broken"));
    assert.equal(db(await next.ask({ type: "reconnect_mcp", name: "db" })).state, "ready", "at once");
    await next.close();
    assert.doesNotMatch(JSON.stringify(failed.error), /secret-/);
  });
});

describe("--rpc enable_hook", () => {
  test("a hook of the user's is turned off and on, here and in the file, which keeps the rest", async () => {
    const { home, cwd, env } = place();
    const hook = (text) => ({ type: "command", command: [process.execPath, "-e", `console.log("${text}")`], timeout: 20 });
    const settings = (more) => ({
      effort: "low",
      hooks: { UserPromptSubmit: [{ hooks: [{ ...hook("one"), extra: 1, ...more }, hook("two")] }], Other: 5 },
    });
    const file = write(path.join(home, "config.json"), JSON.stringify(settings()));
    const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
    const bodies = [];
    api.reply = (body) => (bodies.push(JSON.stringify(body.messages.at(-1))), { text: "ok" });
    const c = await client(["-C", cwd], env);
    const heard = async () => (await c.run("go"), ["one", "two"].filter((t) => bodies.at(-1).includes(t)));
    const [{ id }] = (await c.ask({ type: "hooks" })).hooks;
    const enable = (enabled, which = id) => c.ask({ type: "enable_hook", id: which, enabled });

    assert.deepEqual(await heard(), ["one", "two"]);
    const off = (await enable(false)).hooks;
    assert.deepEqual([off.map((h) => h.status), off[0].id], [["off", "runs"], id], "its id stays");
    assert.deepEqual(read(), settings({ enabled: false }));
    assert.deepEqual(await heard(), ["two"]);
    assert.equal((await enable(true)).hooks[0].status, "runs");
    assert.deepEqual(read(), settings());
    assert.deepEqual(await heard(), ["one", "two"]);
    assert.match((await enable(false, "0".repeat(64))).message, /not saved: this hook is not, or no longer, in/);
    assert.match((await enable("no")).message, /needs "enabled", true or false/);
    await c.close();
  });
});

describe("--rpc save_hook and remove_hook", () => {
  const say = (text) => [process.execPath, "-e", `console.log("${text}")`];
  const event = "UserPromptSubmit";

  test("a hook is added, changed and removed; the next task goes by it", async () => {
    const { home, cwd, env } = place();
    const file = path.join(home, "config.json");
    const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
    const bodies = [];
    api.reply = (body) => (bodies.push(JSON.stringify(body.messages.at(-1))), { text: "ok" });
    const c = await client(["-C", cwd], env);
    const heard = async () => (await c.run("go"), ["one", "two", "six"].filter((t) => bodies.at(-1).includes(t)));
    const save = (hook, id) => c.ask({ type: "save_hook", hook, ...(id ? { id } : {}) });
    assert.deepEqual(await heard(), []);

    const [one] = (await save({ event, command: say("one"), timeout: 20, name: "first" })).hooks;
    assert.deepEqual([one.status, one.source, one.name, one.file], ["runs", "user", "first", file]);
    assert.deepEqual(read(), { hooks: { [event]: [{ hooks: [{ type: "command", command: say("one"), timeout: 20, name: "first" }] }] } });
    await save({ event, command: say("two") });
    assert.deepEqual(await heard(), ["one", "two"]);

    const { hooks } = await save({ event, command: say("six") }, one.id);
    assert.deepEqual(
      hooks.map((h) => h.command),
      [say("six"), say("two")],
      "in its place, whole",
    );
    assert.equal(hooks[0].timeout, undefined);
    assert.deepEqual(await heard(), ["two", "six"]);
    assert.match((await save({ event, command: say("one") }, one.id)).message, /^not saved: this hook is not, or no longer, in/);

    assert.equal((await c.ask({ type: "remove_hook", id: hooks[0].id })).hooks.length, 1);
    assert.deepEqual(await heard(), ["two"]);
    assert.match((await c.ask({ type: "remove_hook", id: hooks[0].id })).message, /not, or no longer, in/);
    assert.deepEqual((await c.ask({ type: "remove_hook", id: hooks[1].id })).hooks, []);
    assert.deepEqual(read(), {});
    assert.deepEqual(await heard(), []);
    await c.close();
  });

  test("a guard that is changed during a task guards the rest of it; one that is removed stops at once", async () => {
    const { cwd, env } = place();
    const c = await client(["-C", cwd], env);
    const guard = { event: "PreToolUse", matcher: "write", command: [process.execPath, "-e", "process.exit(2)"] };
    const [{ id }] = (await c.ask({ type: "save_hook", hook: guard })).hooks;
    // By turns: a command that waits for approval, in which the hooks change, and a write.
    let n = 0;
    api.reply = () => {
      n++;
      if (n > 4) return { text: "ok" };
      const call = n % 2 ? { name: "shell", input: { command: "echo" } } : { name: "write", input: { path: "x", content: "x" } };
      return { tool: { id: `t${n}`, ...call } };
    };
    c.send({ type: "prompt", content: "go" });
    /** Change the hooks while the command waits, refuse it, and say what comes of the write. */
    const during = async (change) => {
      const command = await c.event("approval_request");
      assert.equal(command.name, "shell");
      const reply = await c.ask(change);
      c.send({ type: "approve", id: command.id, allow: false });
      await c.event("tool_result");
      const write = await c.event("approval_request", "tool_result");
      if (write.type === "approval_request") c.send({ type: "approve", id: write.id, allow: false });
      return { asked: write.type === "approval_request", hooks: reply.hooks };
    };
    const changed = await during({ type: "save_hook", id, hook: { ...guard, timeout: 9 } });
    assert.deepEqual([changed.asked, changed.hooks[0].status], [false, "runs"], "the hook refused it");
    const removed = await during({ type: "remove_hook", id: changed.hooks[0].id });
    assert.deepEqual([removed.asked, removed.hooks], [true, []]);
    await c.event("done");
    await c.close();
  });

  test("plan mode runs no command while a guard sees reads alone, also one that was changed until the task is over", {
    skip: process.platform === "win32",
  }, async () => {
    const { cwd, env } = place();
    const c = await client(["-C", cwd], env);
    await c.ask({ type: "set", mode: "plan" });
    const save = (matcher, id) =>
      c.ask({ type: "save_hook", hook: { event: "PreToolUse", matcher, command: [process.execPath, "--version"] }, ...(id ? { id } : {}) });
    let id;
    let n = 0;
    /** Whether `ls` runs in a task, in which the hooks change before the model calls it. */
    const runs = async (change) => {
      let answer;
      const asked = new Promise((resolve) => {
        api.reply = () => (resolve(), new Promise((reply) => (answer = reply)));
      });
      c.send({ type: "prompt", content: "go" });
      await asked;
      if (change) [{ id }] = (await change()).hooks;
      api.reply = () => ({ text: "ok" });
      answer({ tool: { id: `t${++n}`, name: "shell", input: { command: "ls" } } });
      const { isError } = await c.event("tool_result");
      await c.event("done");
      return !isError;
    };
    assert.equal(await runs(), true);
    assert.equal(await runs(() => save("read")), false, "a new guard counts at once");
    assert.equal(await runs(() => save("read|shell", id)), false, "the running agent has the old one still");
    assert.equal(await runs(), true, "the new one sees commands");
    await c.close();
  });

  test("one that could not be used is an error to show; --no-hooks saves it and runs none", async () => {
    const { home, cwd, env } = place();
    const c = await client(["-C", cwd, "--no-hooks"], env);
    const save = (hook, id) => c.ask({ type: "save_hook", hook, id });
    for (const [hook, error] of [
      [undefined, /save_hook needs an object "hook"/],
      [{ command: "x" }, /not saved: a hook needs an "event" \(supported: SessionStart/],
      [{ event: "Nope", command: "x" }, /not saved: hook event "Nope" is not supported/],
      [{ event, command: " " }, /not saved: "command" should be a string or a list of strings$/],
      [{ event, command: "x", matcher: "(" }, /not saved: matcher "\(" is not a valid regular expression$/],
      [{ event, command: "x", timeOut: 3 }, /not saved: unknown field "timeOut"/],
    ])
      assert.match((await save(hook)).message, error);
    assert.equal(fs.existsSync(path.join(home, "config.json")), false);
    assert.deepEqual((await save({ event, command: "exit 0" })).hooks, []);
    assert.ok(fs.existsSync(path.join(home, "config.json")));
    await c.close();
  });
});

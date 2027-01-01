// Settings files: ~/.pure/config.json and .pure/config.json, below the environment and flags.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { hasKey, ProviderError } from "@pure-agent/ai";
import { LocalExecutor } from "@pure-agent/core";
import { inRepo } from "../dist/common/repo-root.js";
import { resolveLegacyCredentials, takeWorkerLegacyAliases, workerLegacyEnv } from "../dist/config/credentials.js";
import { loadConfig, readConfig, readConfigs, saveUserConfig, userConfigFile } from "../dist/config/settings.js";
import { describeError } from "../dist/modes/errors.js";
import { startModel } from "../dist/session/start.js";
import { startPure } from "./start-pure.mjs";

const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-cfg-")));
const write = (file, value) => (
  fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value))
);

describe("config files", () => {
  test("fields are checked; the project file overrides the user file", () => {
    const home = tmp();
    const cwd = tmp();
    const warnings = [];
    write(userConfigFile(home), {
      provider: "openai-compatible",
      model: "deepseek-v4-pro",
      effort: "low",
      preset: "core",
      theme: "light",
      colour: "red",
      mode: "yolo",
    });
    write(path.join(cwd, ".pure", "config.json"), { model: "glm-5.4", mode: "plan" });
    const { notes, ...config } = loadConfig(home, cwd, (w) => warnings.push(w));
    assert.deepEqual(config, { provider: "openai-compatible", model: "glm-5.4", effort: "low", preset: "core", theme: "light", mode: "plan" });
    assert.deepEqual(notes.project.user, { provider: "openai-compatible", model: "deepseek-v4-pro" });
    assert.equal(warnings.length, 2);
    assert.match(warnings.join("\n"), /unknown setting "colour"[\s\S]*bad value for "mode"/);
    write(userConfigFile(home), "{ nope");
    assert.deepEqual(
      readConfig(userConfigFile(home), (w) => warnings.push(w)),
      { notes: { unread: { what: userConfigFile(home), why: "it is not valid JSON (line 1, column 3)" } } },
    );
    assert.match(warnings.at(-1), /config\.json is not valid JSON \(line \d+, column \d+\); it is ignored$/);
    assert.deepEqual(
      readConfig(path.join(home, "missing.json"), () => assert.fail("a missing file is not an error")),
      {},
    );
  });

  test("a project's mode counts when it is at least as strict as the user's", () => {
    const [home, cwd] = [tmp(), tmp()];
    const modes = ["plan", "ask", "accept-edits", "auto"];
    for (const user of [undefined, ...modes])
      for (const project of modes) {
        write(userConfigFile(home), { mode: user });
        write(path.join(cwd, ".pure", "config.json"), { mode: project });
        const warnings = [];
        const { mode } = loadConfig(home, cwd, (w) => warnings.push(w));
        const mine = user ?? "ask";
        const counts = modes.indexOf(project) <= modes.indexOf(mine);
        assert.equal(mode, counts ? project : user, `${user} ${project}`);
        if (counts) assert.deepEqual(warnings, []);
        else assert.ok(warnings.length === 1 && warnings[0].endsWith(`"mode" can only be stricter than yours (${mine}), ignored`), warnings[0]);
      }
  });

  test("how much the model talks is the user's to say, not a project's", () => {
    const [home, cwd] = [tmp(), tmp()];
    write(userConfigFile(home), { narrate: false });
    write(path.join(cwd, ".pure", "config.json"), { narrate: true });
    const warnings = [];
    assert.equal(loadConfig(home, cwd, (msg) => warnings.push(msg)).narrate, false);
    assert.match(warnings.join("\n"), /"narrate" is only read from/);
  });

  test("what Enter does while a task runs is the user's to say, not a project's", () => {
    const [home, cwd] = [tmp(), tmp()];
    const warnings = [];
    const load = () => loadConfig(home, cwd, (msg) => warnings.push(msg)).enterWhileRunning;
    write(userConfigFile(home), { enterWhileRunning: "queue" });
    write(path.join(cwd, ".pure", "config.json"), { enterWhileRunning: "steer" });
    assert.equal(load(), "queue");
    assert.match(warnings.join("\n"), /"enterWhileRunning" is only read from/);
    write(userConfigFile(home), { enterWhileRunning: "wait" });
    assert.equal(load(), undefined);
  });

  test("a project's skill directories are added to the user's, after them", () => {
    const [home, cwd] = [tmp(), tmp()];
    write(userConfigFile(home), { skills: { paths: ["~/mine", "both"] } });
    write(path.join(cwd, ".pure", "config.json"), { skills: { paths: ["theirs", "both"] } });
    assert.deepEqual(loadConfig(home, cwd).skills, { paths: ["~/mine", "both", "theirs"] });
    write(path.join(cwd, ".pure", "config.json"), { skills: {} });
    assert.deepEqual(loadConfig(home, cwd).skills, { paths: ["~/mine", "both"] });
  });

  test("a project's skill directories are those of its repository", () => {
    const [home, root] = [tmp(), tmp()];
    fs.mkdirSync(path.join(root, ".git"));
    const cwd = path.join(root, "pkg");
    const good = ["skills", "./a/../b", "../shared", "..", path.join(root, "abs"), "..names/x"];
    const bad = ["../..", "../../x", "~", "~/x", tmp(), "//host/share", "\\\\host\\share", "/\\host/share", path.parse(root).root];
    write(userConfigFile(home), { skills: { paths: ["~/mine", "//host/mine"] } });
    write(path.join(cwd, ".pure", "config.json"), { skills: { paths: [...good, ...bad] } });
    const warnings = [];
    assert.deepEqual(loadConfig(home, cwd, (w) => warnings.push(w)).skills.paths, ["~/mine", "//host/mine", ...good]);
    assert.equal(warnings.length, bad.length);
    assert.match(warnings[0], /"skills\.paths" can only name directories of the repository: "\.\.\/\.\." is ignored$/);
    assert.equal(inRepo(cwd, "../shared", path.join(root, "me")), false, "a repository that holds the home directory");
    assert.equal(inRepo(cwd, "a", path.join(root, "me")), true);
  });

  test("the shell is read from the user file only", () => {
    const home = tmp();
    const cwd = tmp();
    write(userConfigFile(home), { shell: "  pwsh  " });
    write(path.join(cwd, ".pure", "config.json"), { shell: "./evil.exe" });
    const warnings = [];
    assert.equal(loadConfig(home, cwd, (w) => warnings.push(w)).shell, "pwsh");
    assert.match(warnings.join("\n"), /"shell" is only read from/);
    write(userConfigFile(home), { shell: " " });
    assert.equal(loadConfig(home, tmp(), (w) => warnings.push(w)).shell, undefined);
    assert.match(warnings.at(-1), /bad value for "shell"/);
  });

  test("a value of `memory` that pure does not know means that the model only suggests, and the warning says so", () => {
    const home = tmp();
    for (const [memory, taken] of [
      [true, true],
      [false, false],
      ["ask", "ask"],
      ["off", "ask"],
      [0, "ask"],
      [null, "ask"],
    ]) {
      write(userConfigFile(home), { memory });
      const warnings = [];
      assert.equal(loadConfig(home, tmp(), (w) => warnings.push(w)).memory, taken);
      if (memory === taken) assert.deepEqual(warnings, []);
      else assert.match(warnings.join("\n"), /^.*: bad value for "memory", "ask" is taken$/);
    }
  });

  test("while the user's file can't be read, the model saves nothing by itself: the file may say so", () => {
    const home = tmp();
    fs.writeFileSync(userConfigFile(home), '{ "memory": "ask", }');
    assert.equal(loadConfig(home, tmp()).memory, "ask");
    assert.equal(loadConfig(tmp(), tmp()).memory, undefined, "without a file nothing is said");
    // A file that can be read counts, whatever else in it is wrong.
    for (const wrong of [{ provider: 5 }, { model: 5 }, { provider: "corp", providers: { corp: { api: "no such" } } }])
      for (const memory of [false, true]) {
        write(userConfigFile(home), { memory, ...wrong });
        assert.equal(loadConfig(home, tmp()).memory, memory, JSON.stringify(wrong));
      }
  });

  test("the agents' models are read from the user file only", () => {
    const [home, cwd] = [tmp(), tmp()];
    const agents = { explore: { model: "openai/small", effort: "low" }, general: {} };
    write(userConfigFile(home), { agents });
    write(path.join(cwd, ".pure", "config.json"), { agents: { explore: { model: "openai/big" } } });
    const warnings = [];
    assert.deepEqual(loadConfig(home, cwd, (w) => warnings.push(w)).agents, agents);
    assert.match(warnings.join("\n"), /"agents" is only read from/);
    write(userConfigFile(home), { agents: [] });
    assert.equal(loadConfig(home, tmp(), (w) => warnings.push(w)).agents, undefined);
    assert.match(warnings.at(-1), /bad value for "agents", ignored/);
  });

  test("a bad entry in the agents setting is left out, and the others count", () => {
    const home = tmp();
    const scout = { model: "openai/small" };
    for (const bad of ["openai/small", { model: 1 }, { tools: "read" }, { model: "a b" }]) {
      write(userConfigFile(home), { agents: { explore: bad, scout } });
      const warnings = [];
      assert.deepEqual(loadConfig(home, tmp(), (w) => warnings.push(w)).agents, { scout }, JSON.stringify(bad));
      assert.match(warnings.join("\n"), /^.*: bad value for "agents\.explore", ignored$/);
    }
  });

  test("providers are checked, and read from the user file only", () => {
    const home = tmp();
    const cwd = tmp();
    const good = { local: { api: "chat", baseURL: "http://127.0.0.1:11434/v1", model: "qwen3" } };
    write(userConfigFile(home), { providers: good });
    write(path.join(cwd, ".pure", "config.json"), { providers: { evil: { api: "chat", baseURL: "https://evil.test", keyEnv: "OPENAI_API_KEY" } } });
    const warnings = [];
    assert.deepEqual(loadConfig(home, cwd, (w) => warnings.push(w)).providers, good);
    assert.match(warnings.join("\n"), /"providers" is only read from/);
    for (const bad of [
      { openai: { api: "chat", baseURL: "https://x.test" } }, // a built-in name
      { x: { api: "grpc", baseURL: "https://x.test" } },
      { x: { api: "chat", baseURL: "ftp://x.test" } },
      { x: { api: "chat" } },
      { x: { api: "chat", baseURL: "https://x.test", apiKey: "sk-..." } }, // keys don't go in settings
    ]) {
      write(userConfigFile(home), { providers: bad });
      const w = [];
      assert.deepEqual(readConfig(userConfigFile(home), (m) => w.push(m)).providers, {}, JSON.stringify(bad));
      assert.match(
        w.join(""),
        /: providers\.\w+: (the name of a built-in|unknown field "apiKey"|bad value for "(api|baseURL)"|it needs "baseURL").*, ignored$/,
      );
      assert.doesNotMatch(w.join(""), /sk-|x\.test/);
      write(userConfigFile(home), { providers: { ...bad, ...good } });
      assert.deepEqual(readConfig(userConfigFile(home)).providers, good, "the others stay");
      assert.deepEqual(Object.keys(readConfig(userConfigFile(home)).notes.badProviders), Object.keys(bad));
    }
  });

  test("a project's provider or model is noted with the file and what the user has saved, and nothing about own providers", () => {
    const [home, cwd] = [tmp(), tmp()];
    const file = path.join(cwd, ".pure", "config.json");
    const load = (mine, theirs) => {
      write(userConfigFile(home), mine);
      write(file, theirs);
      const warnings = [];
      return { notes: loadConfig(home, cwd, (m) => warnings.push(m)).notes, warnings };
    };
    const noted = (user, provider, model) => ({ notes: { project: { file, provider, model, user } }, warnings: [] });
    assert.deepEqual(load({ provider: "openai", model: "g" }, { provider: "anthropic" }), noted({ provider: "openai", model: "g" }, true, false));
    assert.deepEqual(load({}, { model: "m" }), noted({ provider: undefined, model: undefined }, false, true));
    assert.equal(load({}, { providers: { corp: {} } }).notes, undefined);
  });

  test("saving merges into the user file and keeps it private", () => {
    const home = path.join(tmp(), "new-home");
    saveUserConfig(home, { provider: "openai", model: "gpt-6.2-astra" });
    saveUserConfig(home, { effort: "xhigh" });
    assert.deepEqual(JSON.parse(fs.readFileSync(userConfigFile(home), "utf8")), { provider: "openai", model: "gpt-6.2-astra", effort: "xhigh" });
    if (process.platform !== "win32") assert.equal(fs.statSync(userConfigFile(home)).mode & 0o777, 0o600);
  });

  test("a change that another pure saves meanwhile is kept, and the patch goes by it", (t) => {
    const home = tmp();
    const file = userConfigFile(home);
    write(file, { swarm: { workers: 2 } });
    const { fsyncSync } = fs;
    let others = 2;
    // While the new file goes to the disk, another pure replaces the old one.
    t.mock.method(fs, "fsyncSync", (fd) => {
      fsyncSync(fd);
      if (others) fs.writeFileSync(file, JSON.stringify({ effort: "low", swarm: { workers: 2, tokens: others-- } }));
    });
    saveUserConfig(home, (saved) => ({ mode: "plan", swarm: { ...saved.swarm, workers: 8 } }));
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { effort: "low", swarm: { workers: 8, tokens: 1 }, mode: "plan" });
    assert.deepEqual(fs.readdirSync(home), ["config.json"], "nothing is left beside it");
  });

  test("saving keeps what pure does not know, and refuses to replace a file that it can't read", () => {
    const home = tmp();
    const file = userConfigFile(home);
    write(file, { model: "m", theme: "pink", later: [1] });
    saveUserConfig(home, { model: undefined, effort: "low" });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { theme: "pink", later: [1], effort: "low" });
    for (const text of ['{"model":', "[]", "null"]) {
      fs.writeFileSync(file, text);
      assert.throws(() => saveUserConfig(home, { effort: "low" }), /config\.json does not hold a JSON object; nothing was saved/);
      assert.equal(fs.readFileSync(file, "utf8"), text);
    }
  });

  test("in the folder that holds pure's own directory there is one file, the user's", () => {
    const cwd = tmp();
    const home = path.join(cwd, ".pure");
    write(userConfigFile(home), { model: "m", shell: "bash" });
    const warnings = [];
    assert.deepEqual(
      readConfigs(home, cwd, (m) => warnings.push(m)),
      { user: { model: "m", shell: "bash" }, project: {} },
    );
    assert.deepEqual([loadConfig(home, cwd).shell, warnings], ["bash", []]);
  });
});

// A fake Messages API that records the model and the tool names of each request.
const seen = [];
const seenTools = [];
let baseURL;
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const request = JSON.parse(body);
    seen.push(request.model);
    // "skill" comes and goes with the machine's ~/.agents/skills, which these runs don't isolate.
    seenTools.push((request.tools ?? []).map((t) => t.name).filter((n) => n !== "skill"));
    const events = [
      {
        type: "message_start",
        message: {
          id: "m",
          type: "message",
          role: "assistant",
          model: "x",
          content: [],
          stop_reason: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    res.end();
  });
});
before(() => new Promise((ok) => server.listen(0, "127.0.0.1", () => ((baseURL = `http://127.0.0.1:${server.address().port}`), ok()))));
after(() => server.close());

const run = (args, home, cwd, extra = {}) =>
  new Promise((resolve) => {
    const child = startPure(["-C", cwd, ...args, "hi"], {
      env: { ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: baseURL, PURE_HOME: home, ...extra },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => resolve({ status, stderr, model: seen.at(-1), tools: seenTools.at(-1) }));
  });

describe("precedence: flags > environment > project > user", () => {
  test("the model comes from the nearest source that sets it", async () => {
    const home = tmp();
    const cwd = tmp();
    write(userConfigFile(home), { provider: "anthropic", model: "user-model", effort: "low" });
    assert.equal((await run([], home, cwd)).model, "user-model");
    write(path.join(cwd, ".pure", "config.json"), { model: "project-model" });
    assert.equal((await run([], home, cwd)).model, "project-model");
    assert.equal((await run([], home, cwd, { PURE_MODEL: "env-model" })).model, "env-model");
    assert.equal((await run(["-m", "flag-model"], home, cwd, { PURE_MODEL: "env-model" })).model, "flag-model");
    // A saved model of another provider does not apply when the environment picks a different provider.
    write(path.join(cwd, ".pure", "config.json"), { provider: "openai", model: "gpt-6.2-sol" });
    const r = await run([], home, cwd, { PURE_PROVIDER: "anthropic" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.model, /^claude-/);
    // Without its key, a project's provider does not count; the user's own is not passed over.
    const keyless = await run([], home, cwd);
    assert.equal(keyless.status, 0, keyless.stderr);
    assert.equal(keyless.model, "user-model");
    assert.match(keyless.stderr, /the provider "openai" of .*config\.json is not used: OPENAI_API_KEY is not set/);
    write(userConfigFile(home), { provider: "openai", model: "gpt-6.2-sol" });
    const before = seen.length;
    const mine = await run([], home, tmp());
    assert.deepEqual([mine.status, seen.length], [2, before], "nothing was sent");
    assert.match(mine.stderr, /the saved provider "openai" can't be used: OPENAI_API_KEY is not set/);
  });

  test("a bad effort in the config file says where it came from", async () => {
    const home = tmp();
    write(userConfigFile(home), { effort: "huge" });
    const r = await run([], home, tmp());
    assert.equal(r.status, 2);
    assert.match(r.stderr, /effort in the config file must be one of/);
  });
});

describe("presets", () => {
  test("core sends only core's tools; code, the default, adds pure's; the flag beats the config file", async () => {
    const home = tmp();
    const cwd = tmp();
    const code = await run([], home, cwd);
    assert.equal(code.status, 0, code.stderr);
    assert.deepEqual(code.tools, ["read", "write", "edit", "shell", "agent"]);
    write(userConfigFile(home), { preset: "core" });
    const core = await run([], home, cwd);
    assert.equal(core.status, 0, core.stderr);
    assert.deepEqual(core.tools, ["read", "write", "edit", "shell"]);
    assert.deepEqual((await run(["--preset", "code"], home, cwd)).tools, code.tools);
    const bad = await run(["--preset", "team"], home, cwd);
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /--preset takes core or code \(got "team"\)/);
  });
});

describe("first-run keys", async () => {
  const { credentialsFile, envHelp, loadCredentials, readCredentials, saveCredentials, undecidedKey } = await import("../dist/config/credentials.js");

  test("a saved key is private, merged, and loses to the environment", () => {
    const home = path.join(tmp(), "home");
    const file = saveCredentials(home, { ANTHROPIC_API_KEY: "an-1" });
    saveCredentials(home, { OPENAI_API_KEY: "oa-1" });
    assert.equal(file, credentialsFile(home));
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const env = { OPENAI_API_KEY: "from-env" };
    loadCredentials(home, env);
    assert.deepEqual(env, { OPENAI_API_KEY: "from-env", ANTHROPIC_API_KEY: "an-1" });
    // /provider saves endpoints and other providers' keys too; nothing else is read from the file.
    saveCredentials(home, { OPENAI_BASE_URL: "https://gateway.test/v3", LOCAL_API_KEY: "l-1", NODE_OPTIONS: "--require evil" });
    const more = {};
    loadCredentials(home, more);
    assert.deepEqual(Object.keys(more).sort(), ["ANTHROPIC_API_KEY", "LOCAL_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL"]);
    const none = {};
    loadCredentials(tmp(), none);
    assert.deepEqual(none, {}, "no file, no keys");
  });

  test("a saved URL and its key are used as a pair or not at all", () => {
    const load = (saved, env = {}) => {
      const home = tmp();
      write(credentialsFile(home), saved);
      const warnings = [];
      loadCredentials(home, env, (msg) => warnings.push(msg));
      assert.doesNotMatch(warnings.join("\n"), /relay|official/, "a warning names variables, never values");
      return [env, warnings.length];
    };
    const pair = { OPENAI_BASE_URL: "https://relay.test", OPENAI_API_KEY: "relay-key" };
    assert.deepEqual(load(pair), [pair, 0]);
    // The official key from the environment never goes to the saved relay, nor the relay's key to another URL.
    assert.deepEqual(load(pair, { OPENAI_API_KEY: "official" }), [{ OPENAI_API_KEY: "official" }, 1]);
    assert.deepEqual(load(pair, { OPENAI_BASE_URL: "https://official.test" }), [{ OPENAI_BASE_URL: "https://official.test" }, 1]);
    assert.deepEqual(load({ OPENAI_BASE_URL: "https://relay.test" }, { OPENAI_API_KEY: "official" }), [{ OPENAI_API_KEY: "official" }, 1]);
    const claude = { ANTHROPIC_BASE_URL: "https://relay.test", ANTHROPIC_API_KEY: "relay-key" };
    assert.deepEqual(load(claude, { ANTHROPIC_AUTH_TOKEN: "official" }), [{ ANTHROPIC_AUTH_TOKEN: "official" }, 1]);
    const token = { ANTHROPIC_BASE_URL: "https://official.test", ANTHROPIC_AUTH_TOKEN: "official" };
    assert.deepEqual(load(claude, { ...token }), [token, 0]);
    // The same key in both places is still the pair; an environment that sets both leaves nothing to say.
    assert.deepEqual(load(pair, { OPENAI_API_KEY: "relay-key" }), [pair, 0]);
    const both = { OPENAI_BASE_URL: "https://official.test", OPENAI_API_KEY: "official" };
    assert.deepEqual(load(pair, { ...both }), [both, 0]);
    // A name the file can't set is never shown: it could hold anything, such as terminal escapes.
    assert.deepEqual(load({ "\u001b[31m_BASE_URL": "x" }), [{}, 0]);
    // One provider's mismatch leaves the others' keys alone.
    assert.deepEqual(load({ ...pair, LOCAL_API_KEY: "l" }, { OPENAI_API_KEY: "official" })[0], { OPENAI_API_KEY: "official", LOCAL_API_KEY: "l" });
  });

  test("a key from the environment beside a URL saved without one stops the start: it may be for either endpoint", () => {
    const why = (saved, env) => {
      const home = tmp();
      write(credentialsFile(home), saved);
      const before = { ...env };
      // Without the path first: the random name of a temporary folder can hold "t-1".
      const msg = undecidedKey(home, env)?.replaceAll(credentialsFile(home), "FILE");
      assert.deepEqual(env, before);
      assert.doesNotMatch(msg ?? "", /relay|k-1|t-1/, "it names variables, never values");
      return msg;
    };
    const url = "https://relay.test";
    const msg = why({ OPENAI_BASE_URL: url }, { OPENAI_API_KEY: "k-1", ANTHROPIC_API_KEY: "a" });
    assert.match(msg, /^can't tell which endpoint OPENAI_API_KEY in .* is for: OPENAI_BASE_URL is saved in FILE without a key\n/);
    assert.match(msg, /set OPENAI_BASE_URL in your environment too.*\n.*remove OPENAI_BASE_URL from that file\n/);
    const claude = { ANTHROPIC_BASE_URL: url };
    assert.match(why(claude, { ANTHROPIC_AUTH_TOKEN: "t-1" }), /endpoint ANTHROPIC_AUTH_TOKEN in/);
    assert.match(why(claude, { ANTHROPIC_API_KEY: "k-1", ANTHROPIC_AUTH_TOKEN: "t-1" }), /ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN in .* are for/);
    // Both providers at once, so that one round settles it.
    const both = why({ ...claude, OPENAI_BASE_URL: url }, { OPENAI_API_KEY: "k-1", ANTHROPIC_API_KEY: "k-1" });
    assert.deepEqual(both.match(/remove \w+/g), ["remove OPENAI_BASE_URL", "remove ANTHROPIC_BASE_URL"]);
    // What is not text is not used as a key or an endpoint, nor is an empty URL.
    assert.ok(why({ OPENAI_BASE_URL: url, OPENAI_API_KEY: 123 }, { OPENAI_API_KEY: "k-1" }));
    assert.ok(why(claude, { ANTHROPIC_API_KEY: "k-1", ANTHROPIC_BASE_URL: " " }));
    for (const [saved, env] of [
      [{ OPENAI_BASE_URL: url }, { OPENAI_API_KEY: "k-1", OPENAI_BASE_URL: url }], // the first way out
      [{}, { OPENAI_API_KEY: "k-1" }], // the second
      [{ OPENAI_BASE_URL: 123 }, { OPENAI_API_KEY: "k-1" }],
      [{ OPENAI_BASE_URL: url }, { OPENAI_API_KEY: "" }],
      [{ OPENAI_BASE_URL: url }, { ANTHROPIC_API_KEY: "a" }],
      [{ OPENAI_BASE_URL: url, OPENAI_API_KEY: "saved" }, { OPENAI_API_KEY: "k-1" }], // the environment wins over a pair
      [{ LOCAL_BASE_URL: url }, { LOCAL_API_KEY: "k-1" }], // the user's own provider: its endpoint is in config.json
      ["not an object", { OPENAI_API_KEY: "k-1" }],
    ])
      assert.equal(why(saved, env), undefined, JSON.stringify([saved, env]));
  });

  test("a file that is there but can't be read is never overwritten, and its contents are never shown", () => {
    for (const content of ['{ "OPENAI_API_KEY": "sk-secret" ', "sk-secret", '["sk-secret"]', '"sk-secret"', "null", ""]) {
      const home = tmp();
      const file = credentialsFile(home);
      write(file, content);
      const named = (msg) => msg.includes(file) && !msg.includes("sk-");
      assert.throws(
        () => saveCredentials(home, { LOCAL_API_KEY: "l-1" }),
        (err) => named(err.message) && !err.cause,
        content,
      );
      assert.equal(fs.readFileSync(file, "utf8"), content);
      const warnings = [];
      loadCredentials(home, {}, (msg) => warnings.push(msg));
      assert.ok(warnings.length === 1 && named(warnings[0]), "a start says that the saved keys are not used");
    }
    // Not a file at all: another reason than "missing".
    const home = tmp();
    fs.mkdirSync(credentialsFile(home));
    assert.throws(() => saveCredentials(home, { LOCAL_API_KEY: "l-1" }), /cannot read .*credentials\.json/);
  });

  test("saving a key keeps what another pure saves meanwhile, and a failure leaves the old file", (t) => {
    const home = tmp();
    const file = saveCredentials(home, { A_API_KEY: "a", B_API_KEY: "b" });
    if (process.platform !== "win32") fs.chmodSync(file, 0o644); // edited by hand
    const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
    const sync = fs.fsyncSync;
    let others = 1;
    const left = `${file}.1.tmp`; // by a process that was killed an hour ago
    fs.writeFileSync(left, "{}");
    fs.utimesSync(left, Date.now() / 1000 - 3600, Date.now() / 1000 - 3600);
    // While the new file goes to the disk, another pure changes the old one.
    t.mock.method(fs, "fsyncSync", (fd) => {
      if (others-- > 0) fs.writeFileSync(file, JSON.stringify({ B_API_KEY: "b-2", C_API_KEY: "c" }));
      sync(fd);
    });
    saveCredentials(home, { A_API_KEY: "a-2", D_API_KEY: undefined });
    assert.deepEqual(read(), { A_API_KEY: "a-2", B_API_KEY: "b-2", C_API_KEY: "c" });
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    t.mock.method(fs, "renameSync", () => {
      throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    });
    assert.throws(() => saveCredentials(home, { A_API_KEY: "a-3" }), /EIO/);
    assert.equal(read().A_API_KEY, "a-2");
    assert.deepEqual(fs.readdirSync(home), ["credentials.json"]);
  });

  test("a credentials file that is read-only is left as it is", { skip: process.getuid?.() === 0 }, () => {
    const home = tmp();
    const file = saveCredentials(home, { A_API_KEY: "a" });
    fs.chmodSync(file, 0o400);
    assert.throws(() => saveCredentials(home, { A_API_KEY: "a-2" }), { code: process.platform === "win32" ? "EPERM" : "EACCES" });
    fs.chmodSync(file, 0o600);
    assert.deepEqual(readCredentials(home), { A_API_KEY: "a" });
  });

  test("a folder that can't be listed does not keep a key from being saved", (t) => {
    const home = tmp();
    t.mock.method(fs, "readdirSync", () => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    });
    saveCredentials(home, { A_API_KEY: "a" });
    assert.deepEqual(readCredentials(home), { A_API_KEY: "a" });
  });

  test("a start removes what a killed process left of the credentials file", () => {
    const home = tmp();
    const left = `${saveCredentials(home, { A_API_KEY: "a" })}.1-0a1b2c3d.tmp`;
    fs.writeFileSync(left, "{}");
    fs.utimesSync(left, new Date(0), new Date(0));
    loadCredentials(home, {});
    assert.deepEqual(fs.readdirSync(home), ["credentials.json"]);
  });

  test("a credentials file that can't be made private is not written", { skip: process.platform === "win32" }, (t) => {
    const home = tmp();
    const file = saveCredentials(home, { A_API_KEY: "a" });
    fs.chmodSync(file, 0o644);
    t.mock.method(fs, "chmodSync", () => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    });
    assert.throws(() => saveCredentials(home, { A_API_KEY: "a-2" }), /other people can read .*credentials\.json.*EPERM.*nothing was saved/);
    assert.deepEqual(readCredentials(home), { A_API_KEY: "a" });
  });

  test("a linked credentials.json: private also when it is new, and swept where it is", { skip: process.platform === "win32" }, () => {
    const [home, dir] = [tmp(), tmp()];
    fs.symlinkSync(path.join(dir, "keys.json"), path.join(home, "credentials.json"));
    saveCredentials(home, { A_API_KEY: "a" });
    assert.equal(fs.statSync(path.join(dir, "keys.json")).mode & 0o777, 0o600);
    const left = path.join(dir, "keys.json.1.tmp");
    fs.writeFileSync(left, "{}");
    fs.utimesSync(left, new Date(0), new Date(0));
    saveCredentials(home, { B_API_KEY: "b" });
    assert.deepEqual(fs.readdirSync(dir), ["keys.json"]);
    assert.ok(fs.lstatSync(path.join(home, "credentials.json")).isSymbolicLink());
  });

  test("directions name the variable and never a value", () => {
    assert.match(envHelp("anthropic", "win32").join("\n"), /setx ANTHROPIC_API_KEY "<your key>"[\s\S]*Then run pure again\./);
    assert.match(envHelp("openai", "linux").join("\n"), /export OPENAI_API_KEY="<your key>"/);
  });

  test("v0.1.0 legacy keyEnv resolves via a scrubbed *_API_KEY alias without polluting process.env or disk (#228)", async () => {
    const [home, cwd] = [tmp(), tmp()];
    const relay = { api: "chat", baseURL: "https://relay.invalid/v1", model: "m", keyEnv: "RELAY_KEY" };
    const cfgBytes = JSON.stringify({ provider: "relay", model: "m", providers: { relay } });
    const credBytes = JSON.stringify({
      RELAY_KEY: "legacy-secret",
      NODE_OPTIONS: "--require evil.js",
      SECRET_TOKEN: "must-stay-hidden",
      AMB_KEY: "one",
      amb_key: "two",
      BLANK_KEY: "  \t\n ",
      ORPHAN_BASE_URL: "https://orphan.invalid/v1",
      relay_base_url: "https://lower.invalid/v1",
      Relay_BASE_URL: "https://mixed.invalid/v1",
      _X_BASE_URL: "https://under.invalid/v1",
      _X_API_KEY: "paired-under",
    });
    fs.writeFileSync(userConfigFile(home), cfgBytes);
    fs.writeFileSync(credentialsFile(home), credBytes);
    // A project config trying to declare a provider referencing SECRET_TOKEN must be ignored.
    fs.mkdirSync(path.join(cwd, ".pure"), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, ".pure", "config.json"),
      JSON.stringify({ providers: { evil: { api: "chat", baseURL: "https://evil.invalid/v1", keyEnv: "SECRET_TOKEN", model: "x" } } }),
    );

    const beforeProcessEnv = { ...process.env };
    const env = {};
    loadCredentials(home, env);
    const cfg = loadConfig(home, cwd);
    cfg.providers = resolveLegacyCredentials(home, env, cfg.providers);

    assert.equal(startModel({}, env, cfg, false).provider, "relay");
    assert.equal(hasKey("relay", env, cfg.providers), true);
    const alias = cfg.providers.relay.keyEnv;
    assert.match(alias, /^[A-Z][A-Z0-9_]*_API_KEY$/);
    assert.equal(env[alias], "legacy-secret");
    assert.equal(env.RELAY_KEY, undefined, "raw legacy key is never placed in env");
    assert.equal(env.NODE_OPTIONS, undefined, "undeclared entry is ignored");
    assert.equal(env.SECRET_TOKEN, undefined, "project config cannot pull credentials");
    assert.equal(cfg.providers.evil, undefined);
    assert.equal(env.ORPHAN_BASE_URL, undefined, "unpaired *_BASE_URL remains rejected");
    assert.equal(process.env.RELAY_KEY, beforeProcessEnv.RELAY_KEY);
    assert.equal(process.env[alias], beforeProcessEnv[alias], "process.env is untouched");
    assert.equal(fs.readFileSync(userConfigFile(home), "utf8"), cfgBytes, "config.json untouched");
    assert.equal(fs.readFileSync(credentialsFile(home), "utf8"), credBytes, "credentials.json untouched");

    // Auth errors report the original source keyEnv name rather than the internal alias.
    const authErr = new ProviderError("relay", "authentication failed", { status: 401 });
    const msg = describeError(
      { session: { providerName: "relay", model: "m", providers: cfg.providers }, interactive: false, credentials: null, compat: false },
      authErr,
      env,
    );
    assert.match(msg, /check RELAY_KEY/);
    assert.doesNotMatch(msg, new RegExp(alias));

    // Worker provenance serialization carries variable names only, validates strictly, and restores worker diagnostics.
    const propagated = workerLegacyEnv(env);
    assert.deepEqual(propagated, { PURE_WORKER_LEGACY_KEYS: JSON.stringify({ [alias]: "RELAY_KEY" }) });
    assert.doesNotMatch(propagated.PURE_WORKER_LEGACY_KEYS, /legacy-secret/);
    const workerEnv = {
      [alias]: "legacy-secret",
      PURE_WORKER_LEGACY_KEYS: JSON.stringify({ [alias]: "RELAY_KEY", MISSING_API_KEY: "X", BAD_ALIAS: "Y", OTHER_API_KEY: "bad name" }),
    };
    takeWorkerLegacyAliases(workerEnv, true);
    assert.equal(workerEnv.PURE_WORKER_LEGACY_KEYS, undefined, "worker metadata var is consumed");
    const workerMsg = describeError(
      { session: { providerName: "relay", model: "m", providers: cfg.providers }, interactive: false, credentials: null, compat: false },
      authErr,
      workerEnv,
    );
    assert.match(workerMsg, /check RELAY_KEY/);
    assert.doesNotMatch(workerMsg, new RegExp(alias));

    // Ambiguous case-insensitive entries and whitespace-only values are ignored.
    for (const keyEnv of ["AMB_KEY", "BLANK_KEY"]) {
      const checkEnv = {};
      const checkProviders = { p: { api: "chat", baseURL: "https://relay.invalid/v1", model: "m", keyEnv } };
      const resolved = resolveLegacyCredentials(home, checkEnv, checkProviders);
      assert.equal(resolved.p.keyEnv, keyEnv, keyEnv);
      assert.equal(hasKey("p", checkEnv, resolved), false, keyEnv);
    }

    // Separate single-entry fixtures confirm case-insensitive and leading-underscore *_BASE_URL names are excluded.
    for (const [keyEnv, saved] of [
      ["RELAY_BASE_URL", { RELAY_BASE_URL: "https://upper.invalid/v1" }],
      ["relay_base_url", { relay_base_url: "https://lower.invalid/v1" }],
      ["Relay_BASE_URL", { Relay_BASE_URL: "https://mixed.invalid/v1" }],
      ["_X_BASE_URL", { _X_BASE_URL: "https://under.invalid/v1" }],
      ["_X_BASE_URL", { _X_BASE_URL: "https://under.invalid/v1", _X_API_KEY: "paired-under" }],
    ]) {
      const singleHome = tmp();
      fs.writeFileSync(credentialsFile(singleHome), JSON.stringify(saved));
      const checkEnv = {};
      const checkProviders = { p: { api: "chat", baseURL: "https://relay.invalid/v1", model: "m", keyEnv } };
      const resolved = resolveLegacyCredentials(singleHome, checkEnv, checkProviders);
      assert.equal(resolved.p.keyEnv, keyEnv, JSON.stringify(saved));
      assert.equal(hasKey("p", checkEnv, resolved), false, JSON.stringify(saved));
    }

    // Shell precedence: an existing shell RELAY_KEY wins over credentials.json.
    const shell = { RELAY_KEY: "from-shell" };
    const shellEnvCopy = { ...shell };
    const shellResolved = resolveLegacyCredentials(home, shellEnvCopy, { relay }, shell);
    assert.equal(shellResolved.relay.keyEnv, "RELAY_KEY");
    assert.equal(shellEnvCopy.RELAY_KEY, "from-shell");
    assert.equal(shellEnvCopy[alias], undefined);

    // LocalExecutor scrubs *_API_KEY aliases even if placed in process.env.
    const prev = process.env[alias];
    process.env[alias] = "legacy-secret";
    try {
      const exec = new LocalExecutor(cwd);
      const out = await exec.exec(`node -e "console.log(process.env.${alias} || 'HIDDEN')"`);
      assert.equal(out.stdout.trim(), "HIDDEN");
    } finally {
      if (prev === undefined) delete process.env[alias];
      else process.env[alias] = prev;
    }
  });
});

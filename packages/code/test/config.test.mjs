// Settings files: ~/.pure/config.json and .pure/config.json, below the environment and flags.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { loadConfig, readConfig, saveUserConfig, userConfigFile } from "../dist/config/settings.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const cli = path.join(root, "packages/code/dist/main.js");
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
    assert.deepEqual(
      loadConfig(home, cwd, (w) => warnings.push(w)),
      { provider: "openai-compatible", model: "glm-5.4", effort: "low", preset: "core", theme: "light", mode: "plan" },
    );
    assert.equal(warnings.length, 2);
    assert.match(warnings.join("\n"), /unknown setting "colour"[\s\S]*bad value for "mode"/);
    write(userConfigFile(home), "{ nope");
    assert.deepEqual(
      readConfig(userConfigFile(home), (w) => warnings.push(w)),
      {},
    );
    assert.match(warnings.at(-1), /not valid JSON/);
    assert.deepEqual(
      readConfig(path.join(home, "missing.json"), () => assert.fail("a missing file is not an error")),
      {},
    );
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
      assert.equal(readConfig(userConfigFile(home), (m) => w.push(m)).providers, undefined, JSON.stringify(bad));
      assert.match(w.join(""), /bad value for "providers"/);
    }
  });

  test("saving merges into the user file and keeps it private", () => {
    const home = path.join(tmp(), "new-home");
    saveUserConfig(home, { provider: "openai", model: "gpt-6.2-astra" });
    saveUserConfig(home, { effort: "xhigh" });
    assert.deepEqual(JSON.parse(fs.readFileSync(userConfigFile(home), "utf8")), { provider: "openai", model: "gpt-6.2-astra", effort: "xhigh" });
    if (process.platform !== "win32") assert.equal(fs.statSync(userConfigFile(home)).mode & 0o777, 0o600);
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
    const child = spawn(process.execPath, [cli, "-C", cwd, ...args, "hi"], {
      windowsHide: true,
      env: {
        ...process.env,
        OPENAI_API_KEY: "",
        OPENAI_BASE_URL: "",
        PURE_PROVIDER: "",
        PURE_MODEL: "",
        PURE_EFFORT: "",
        ANTHROPIC_MODEL: "",
        ANTHROPIC_API_KEY: "test-key",
        ANTHROPIC_BASE_URL: baseURL,
        NO_COLOR: "1",
        PURE_HOME: home,
        ...extra,
      },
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
    // Without the saved provider's key (a key given for one session in the setup), the saved provider is skipped.
    const keyless = await run([], home, cwd);
    assert.equal(keyless.status, 0, keyless.stderr);
    assert.match(keyless.model, /^claude-/);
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
  const { credentialsFile, envHelp, loadCredentials, saveCredential } = await import("../dist/config/credentials.js");

  test("a saved key is private, merged, and loses to the environment", () => {
    const home = path.join(tmp(), "home");
    const file = saveCredential(home, "ANTHROPIC_API_KEY", "an-1");
    saveCredential(home, "OPENAI_API_KEY", "oa-1");
    assert.equal(file, credentialsFile(home));
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const env = { OPENAI_API_KEY: "from-env" };
    loadCredentials(home, env);
    assert.deepEqual(env, { OPENAI_API_KEY: "from-env", ANTHROPIC_API_KEY: "an-1" });
    // /provider saves endpoints and other providers' keys too; nothing else is read from the file.
    saveCredential(home, "OPENAI_BASE_URL", "https://gateway.test/v3");
    saveCredential(home, "LOCAL_API_KEY", "l-1");
    saveCredential(home, "NODE_OPTIONS", "--require evil");
    const more = {};
    loadCredentials(home, more);
    assert.deepEqual(Object.keys(more).sort(), ["ANTHROPIC_API_KEY", "LOCAL_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL"]);
    const none = {};
    loadCredentials(tmp(), none);
    assert.deepEqual(none, {}, "no file, no keys");
  });

  test("directions name the variable and never a value", () => {
    assert.match(envHelp("anthropic", "win32").join("\n"), /setx ANTHROPIC_API_KEY "<your key>"[\s\S]*Then run pure again\./);
    assert.match(envHelp("openai", "linux").join("\n"), /export OPENAI_API_KEY="<your key>"/);
  });

  test("loadCredentials loads saved custom keyEnv names declared in user config while still blocking others (#228)", async () => {
    const home = path.join(tmp(), "home");
    saveCredential(home, "RELAY_KEY", "relay-saved");
    saveCredential(home, "NODE_OPTIONS", "--require evil");
    const env = {};
    loadCredentials(home, env, ["RELAY_KEY"]);
    assert.deepEqual(env, { RELAY_KEY: "relay-saved" });
    const withEnv = { RELAY_KEY: "from-env" };
    loadCredentials(home, withEnv, ["RELAY_KEY"]);
    assert.equal(withEnv.RELAY_KEY, "from-env");

    // End-to-end startup: a saved provider using keyEnv: RELAY_KEY (as in providers-and-models.md) is loaded on restart.
    const cliHome = tmp();
    const cwd = tmp();
    write(userConfigFile(cliHome), {
      provider: "relay",
      model: "claude-x",
      providers: { relay: { api: "anthropic", baseURL, keyEnv: "RELAY_KEY", model: "claude-x" } },
    });
    saveCredential(cliHome, "RELAY_KEY", "relay-saved");
    // A project config trying to smuggle NODE_OPTIONS via providers.keyEnv is ignored.
    write(path.join(cwd, ".pure", "config.json"), {
      providers: { evil: { api: "chat", baseURL, keyEnv: "NODE_OPTIONS" } },
    });
    saveCredential(cliHome, "NODE_OPTIONS", "--require nonexistent-evil");
    const r = await run([], cliHome, cwd, { ANTHROPIC_API_KEY: "", ANTHROPIC_BASE_URL: "" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.model, "claude-x");
  });
});

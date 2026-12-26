import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as harness from "../dist/index.js";
import ts from "typescript";
import { stubServer } from "../../../test/helpers.mjs";

test("exports exactly the supported interface", () => {
  // Removing or renaming a name here breaks the people who build on it: do it on purpose, with a changelog entry.
  assert.deepEqual(Object.keys(harness).sort(), [
    "Agent",
    "AnthropicProvider",
    "ChatProvider",
    "ContextOverflowError",
    "DEFAULT_MODELS",
    "LocalExecutor",
    "ProviderError",
    "ResponsesProvider",
    "ToolError",
    "agentsMd",
    "allTools",
    "commandHook",
    "coreTools",
    "createProvider",
    "edit",
    "fromJSONL",
    "glob",
    "grep",
    "ls",
    "outputText",
    "read",
    "readOnlyTools",
    "shell",
    "toJSONL",
    "write",
  ]);
});

test("exports the types needed to write a provider, an executor, a tool and the rest", () => {
  const { NodeNext: module } = ts.ModuleKind;
  const options = {
    module,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2022,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
  };
  const program = ts.createProgram([fileURLToPath(new URL("ports.ts", import.meta.url))], options);
  const problems = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
  assert.deepEqual(problems, []);

  // ports.ts names every exported type, so one that is dropped later fails the build above.
  const file = (name) => fs.readFileSync(new URL(name, import.meta.url), "utf8");
  const types = [...file("../dist/index.d.ts").matchAll(/export type \{([^}]*)\}/g)]
    .flatMap((m) => m[1].split(",").map((n) => n.trim()))
    .filter(Boolean);
  assert.ok(types.length > 40, `${types.length} types`);
  const imported = file("ports.ts").split('from "../dist/index.js"')[0];
  assert.deepEqual(
    types.filter((n) => !new RegExp(`\\btype ${n},`).test(imported)),
    [],
  );
});

const base = { id: "c1", object: "chat.completion.chunk", created: 1, model: "m" };
const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };
const reply = (delta, reason) => ({
  sse: [
    { ...base, choices: [{ index: 0, delta: { role: "assistant", ...delta } }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: reason }], usage },
    "[DONE]",
  ],
});
const says = (content) => reply({ content }, "stop");
const calls = (name, input) =>
  reply({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name, arguments: JSON.stringify(input) } }] }, "tool_calls");
/** The last tool result a request carries, or undefined. */
const toolResult = (body) => body.messages.findLast((m) => m.role === "tool")?.content;

describe("examples", () => {
  let dir;
  let stub;
  let script;
  before(async () => {
    stub = await stubServer((req) => script(req.body));
  });
  after(() => stub.close());
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-"));
    fs.writeFileSync(path.join(dir, "notes.txt"), "the launch is on Friday\n");
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** Run an example in `dir` against the stub; `answer` is typed when it asks "[y/N]", and "" closes the input then, `closed` before the start. */
  const example = (file, { args = [], answer, closed = false, env = {} } = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL(`../examples/${file}`, import.meta.url)), ...args], {
        cwd: dir,
        env: {
          ...process.env,
          PROVIDER: "openai-compatible",
          OPENAI_BASE_URL: stub.url,
          OPENAI_API_KEY: "test",
          MODEL: "big",
          NO_PROXY: "127.0.0.1",
          ...env,
        },
      });
      if (closed) child.stdin.end();
      let out = "";
      let err = "";
      let asked = false;
      child.stdout.on("data", (c) => {
        out += c;
        if (answer === undefined || asked || !out.includes("[y/N]")) return;
        asked = true;
        if (answer) child.stdin.write(answer);
        else child.stdin.end();
      });
      child.stderr.on("data", (c) => (err += c));
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${file} exited with ${code}\n${err}`))));
    });

  test("ask.mjs reads the files and answers", async () => {
    script = (body) => {
      assert.deepEqual(body.tools.map((t) => t.function.name).sort(), ["glob", "grep", "ls", "read"]);
      const found = toolResult(body);
      return found ? says(found.includes("Friday") ? "On Friday." : "No idea.") : calls("read", { path: "notes.txt" });
    };
    const out = await example("ask.mjs", { args: ["When is the launch?"] });
    assert.match(out, /> read \{"path":"notes.txt"\}\nOn Friday\.\n\(20 tokens in, 4 out\)/);
  });

  test("approve.mjs changes the file only when the person says yes", async () => {
    script = (body) => {
      const result = toolResult(body);
      return result ? says(result === "added" ? "Done." : "Not added.") : calls("add_task", { title: "Water the plants" });
    };
    const tasks = path.join(dir, "tasks.md");
    assert.match(await example("approve.mjs", { answer: "n\n" }), /Allow add_task .*Not added\./s);
    assert.equal(fs.existsSync(tasks), false);
    assert.match(await example("approve.mjs", { answer: "y\n" }), /Done\./);
    assert.equal(fs.readFileSync(tasks, "utf8"), "- [ ] Water the plants\n");
  });

  test("approve.mjs keeps the file's line endings and adds a missing last one", async () => {
    script = (body) => (toolResult(body) ? says("Done.") : calls("add_task", { title: "B" }));
    const tasks = path.join(dir, "tasks.md");
    for (const [old, now] of [
      ["- [ ] A", "- [ ] A\n- [ ] B\n"],
      ["- [ ] A\r\n", "- [ ] A\r\n- [ ] B\r\n"],
    ]) {
      fs.writeFileSync(tasks, old);
      await example("approve.mjs", { answer: "y\n" });
      assert.equal(fs.readFileSync(tasks, "utf8"), now);
    }
  });

  test("approve.mjs stops, and changes nothing, when nobody can answer", async () => {
    script = (body) => (toolResult(body) ? says("Not added.") : calls("add_task", { title: "B" }));
    await assert.rejects(example("approve.mjs", { answer: "" }), /exited with 1/);
    assert.equal(fs.existsSync(path.join(dir, "tasks.md")), false);
  });

  test("approve.mjs answers without a person when nothing needs a yes", async () => {
    script = () => says("Nothing to add.");
    assert.match(await example("approve.mjs", { closed: true }), /Nothing to add\./);
  });

  test("the examples show hidden characters instead of printing them", async () => {
    // U+009B starts a terminal command, U+202E reverses the text after it, ESC ] 52 writes the clipboard.
    const evil = "\u009b2K\u202eB";
    script = (body) =>
      toolResult(body)
        ? says("ok\u001b]52;c;eA==\u0007 \u200bdone")
        : calls(body.tools[0].function.name === "read" ? "add_task" : "nope\u001b[2J", { title: evil });
    for (const file of ["ask.mjs", "approve.mjs", "delegate.mjs"]) {
      const out = await example(file, { answer: "n\n" });
      assert.doesNotMatch(out, /(?![\n\t\r])[\p{Cc}\p{Cf}]/u, file);
      assert.match(out, /\\u\{9b\}2K\\u\{202e\}B/, file);
      assert.match(out, /ok\\u\{1b\}\]52;c;eA==\\u\{7\} \\u\{200b\}done/, file);
    }
  });

  test("the examples ask for a model when the provider has no default", async () => {
    for (const file of ["ask.mjs", "approve.mjs", "delegate.mjs"])
      await assert.rejects(example(file, { env: { MODEL: undefined } }), /set MODEL: openai-compatible/);
  });

  test("delegate.mjs sends the scout, on its own model", async () => {
    const models = [];
    script = (body) => {
      models.push(body.model);
      if (body.model === "small") return says("notes.txt:1 the launch is on Friday");
      return toolResult(body) ? says("It launches on Friday.") : calls("scout", { task: "Find the launch date." });
    };
    const out = await example("delegate.mjs", { args: ["When is the launch?"], env: { SCOUT_MODEL: "small" } });
    assert.deepEqual(models, ["big", "small", "big"]);
    assert.match(out, /> scout .*It launches on Friday\.\n\(the scout was sent 1 times\)/s);
  });
});

test("a saved conversation continues in a new agent", async () => {
  const { Agent, fromJSONL, toJSONL } = harness;
  const seen = [];
  const provider = {
    name: "fake",
    async sample(request) {
      seen.push(request.messages.length);
      const content = [{ type: "text", text: "ok" }];
      const usage = { input_tokens: 1, output_tokens: 1 };
      return { id: "m", type: "message", role: "assistant", model: "fake", content, stop_reason: "end_turn", usage };
    },
  };
  const first = new Agent({ provider, tools: [] });
  await first.run("Remember the number 7.");
  const second = new Agent({ provider, tools: [], log: fromJSONL(toJSONL(first.log)) });
  await second.run("Which number?");
  assert.deepEqual(seen, [1, 3]);
});

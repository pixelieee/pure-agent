// The CLI under test against a fake Messages API, shared by the cli*.test.mjs files (each its own process, so they
// run side by side). Importing it starts the API before the file's tests and stops it after.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before } from "node:test";

// Children read settings from PURE_HOME: an empty one keeps the user's own config out of the tests.
process.env.PURE_HOME = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "pure-home-"));

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-test-")));
export const cli = path.join(root, "packages/code/dist/main.js");

// A fake Messages API on localhost. `api.reply` decides each response from the request body; a promise
// holds it back. `tool` is one call, `tools` several in one response.
// `api.models` is its model list.
export const api = { reply: () => ({ text: "hi" }), models: [] };
/** Where the fake API listens; set before the tests run. */
export let baseURL;
const server = http.createServer((req, res) => {
  if (req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ data: api.models, has_more: false }));
  }
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", async () => {
    const r = await api.reply(JSON.parse(body));
    if (r.status) {
      res.writeHead(r.status, { "content-type": "application/json" });
      return res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: r.error } }));
    }
    const calls = r.tools ?? (r.tool ? [r.tool] : []);
    const blocks = calls.map((t) => ({
      start: { type: "tool_use", id: t.id, name: t.name, input: {} },
      delta: { type: "input_json_delta", partial_json: JSON.stringify(t.input) },
    }));
    if (!blocks.length) blocks.push({ start: { type: "text", text: "" }, delta: { type: "text_delta", text: r.text } });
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
      ...blocks.flatMap((block, index) => [
        { type: "content_block_start", index, content_block: block.start },
        { type: "content_block_delta", index, delta: block.delta },
        { type: "content_block_stop", index },
      ]),
      { type: "message_delta", delta: { stop_reason: r.stop ?? (calls.length ? "tool_use" : "end_turn") }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    res.end();
  });
});
before(() => new Promise((ok) => server.listen(0, "127.0.0.1", () => ((baseURL = `http://127.0.0.1:${server.address().port}`), ok()))));
after(() => server.close());

/**
 * Start the CLI against the fake API. Returns the child and an async iterator of its stdout lines. stdin is
 * closed at once (a one-shot run reads piped stdin to its end), except for --rpc or when `input` is false.
 */
export function start(args, extraEnv = {}, input) {
  // Other providers' credentials are cleared, so the run can only go to the fake API.
  const others = { OPENAI_API_KEY: "", OPENAI_BASE_URL: "", PURE_PROVIDER: "" };
  const env = {
    ...process.env,
    ...others,
    ANTHROPIC_API_KEY: "test-key",
    ANTHROPIC_BASE_URL: baseURL,
    NO_COLOR: "1",
    PURE_MODEL: "",
    ANTHROPIC_MODEL: "",
    ...extraEnv,
  };
  const child = spawn(process.execPath, [cli, ...args], { windowsHide: true, env, stdio: ["pipe", "pipe", "pipe"] });
  if (typeof input === "string") child.stdin.end(input);
  else if (input !== false && !args.includes("--rpc")) child.stdin.end();
  const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const exited = new Promise((ok) => child.on("close", (code) => ok(code)));
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  return { child, exited, lines, stderr: () => stderr, next: async () => JSON.parse((await lines.next()).value) };
}
export async function jsonRun(args, env) {
  const run = start(["--json", ...args], env);
  const output = [];
  for await (const line of run.lines) output.push(JSON.parse(line));
  return { output, code: await run.exited, stderr: run.stderr() };
}
export const toolThenDone = (tool) => (body) => (body.messages.length === 1 ? { tool } : { text: "done" });
/**
 * `pure --rpc` with its `ready` line read. `ask` sends a line with a `req` and returns the line that answers it.
 * The process is killed after 30 s, so a reply that never comes fails the test that waits for it.
 */
export async function client(args = [], env = {}) {
  const p = start(["--rpc", ...args], env);
  const limit = setTimeout(() => p.child.kill(), 30_000);
  void p.exited.then(() => clearTimeout(limit));
  const next = async () => {
    const { value } = await p.lines.next();
    assert.ok(value, `pure ended before the line that the test waits for. stderr: ${p.stderr()}`);
    return JSON.parse(value);
  };
  const ready = await next();
  const send = (msg) => p.child.stdin.write(`${JSON.stringify(msg)}\n`);
  let n = 0;
  const seen = [];
  const until = async (match) => {
    for (;;) {
      const line = await next();
      seen.push(line);
      if (match(line)) return line;
    }
  };
  const event = (...types) => until((l) => types.includes(l.event?.type)).then((l) => l.event);
  return {
    ready,
    send,
    seen,
    event,
    until,
    ask: (msg) => {
      const req = ++n;
      send({ ...msg, req });
      return until((l) => l.req === req);
    },
    run: async (content, more) => (send({ type: "prompt", content, ...more }), event("done")),
    kill: (signal) => p.child.kill(signal),
    exited: p.exited,
    close: async () => (p.child.stdin.end(), assert.equal(await p.exited, 0, p.stderr())),
    /** Everything it has written, on both streams. */
    output: () => JSON.stringify([ready, ...seen]) + p.stderr(),
  };
}

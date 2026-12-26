// A command may print without end: what is kept of it, and shown live, has a limit.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { Agent, LocalExecutor, shell } from "@pure-agent/core";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";
import { OutputBuffer } from "../dist/output-buffer.js";

test("all of a short output is kept", () => {
  const b = new OutputBuffer(10);
  for (const s of ["abc", "", "defg", "hij"]) b.add(s);
  assert.equal(String(b), "abcdefghij");
  assert.equal(b.length, 10);
});

test("a long output keeps its start and its end, and says how much is missing between them", () => {
  const b = new OutputBuffer(20);
  let all = "";
  for (let i = 0; i < 1_000; i++) {
    const chunk = `${i},`;
    b.add(chunk);
    all += chunk;
    assert.ok(String(b).length < 20 * 1.5 + 60, "the size has a limit");
  }
  const [, start, omitted, end] = /^(.*)\n\n\.\.\. \[(\d+) characters omitted\] \.\.\.\n\n(.*)$/.exec(String(b));
  assert.ok(start.length >= 10 && all.startsWith(start), start);
  assert.ok(end.length >= 10 && all.endsWith(end), end);
  assert.equal(start.length + Number(omitted) + end.length, all.length);
  assert.equal(b.length, all.length);
});

test("a command that prints more than fits: a limited result, a limited live output, and the true count", async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-output-")));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, "flood.cjs");
  // 30,000,000 characters, written one part after the other.
  fs.writeFileSync(script, 'let n = 300; const go = () => n-- && process.stdout.write("x".repeat(100_000), go); go();');
  const exec = new LocalExecutor(dir);
  const command = `${exec.shell === "PowerShell" ? "& " : ""}"${process.execPath}" "${script}"`;
  let kept;
  const watched = Object.create(exec, { exec: { value: async (...args) => (kept = await exec.exec(...args)) } });
  const client = fakeClient((n) =>
    n === 1 ? { stop_reason: "tool_use", content: [toolUse("c1", "shell", { command })] } : { content: [text("ok")] },
  );
  const agent = new Agent({ client, tools: [shell], executor: watched });
  let live = "";
  await agent.run("go", { onEvent: ({ event }) => event.type === "tool_output" && (live += event.delta) });
  const printed = kept.printed.stdout;
  assert.ok(printed >= 30_000_000);
  assert.ok(kept.stdout.length < 16_000_000, `${kept.stdout.length} characters kept`);
  const result = agent.log.find((e) => e.type === "tool_result").output;
  assert.match(result, new RegExp(`\\[${printed - 20_000} characters omitted\\]`));
  assert.match(live, /^x{1000000}\n\[live output stops here, after 1,000,000 characters; the call goes on\]\n$/);
});

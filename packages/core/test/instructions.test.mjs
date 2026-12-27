import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { Agent, agentsMd, LocalExecutor, renderInstructions } from "@pure-agent/core";
import { fakeClient, text } from "../../../test/helpers.mjs";

const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-agents-")));
const put = (file, body) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
};

/** A repository: root/.git, root/AGENTS.md, root/pkg/CLAUDE.md, root/pkg/app (the cwd). */
function repo() {
  const root = tmp();
  fs.mkdirSync(path.join(root, ".git"));
  put(path.join(root, "AGENTS.md"), "root rules\n");
  put(path.join(root, "pkg", "CLAUDE.md"), "pkg rules\n");
  const cwd = path.join(root, "pkg", "app");
  fs.mkdirSync(cwd, { recursive: true });
  return { root, cwd, home: tmp() };
}

describe("agentsMd()", () => {
  test("walks from the cwd up to the .git root, reads root first, CLAUDE.md only without AGENTS.md", async () => {
    const { root, cwd, home } = repo();
    put(path.join(cwd, "AGENTS.md"), "app rules\n");
    put(path.join(cwd, "CLAUDE.md"), "claude-only rules\n");
    put(path.join(home, "AGENTS.md"), "my rules\n");
    put(path.join(path.dirname(root), "AGENTS.md"), "above the repo\n");
    const r = await agentsMd({ home, userHome: tmp() })(new LocalExecutor(cwd));
    assert.deepEqual(
      r.files.map((f) => [f.scope, f.text]),
      [
        ["user", "my rules\n"],
        ["project", "root rules\n"],
        ["project", "pkg rules\n"],
        ["project", "app rules\n"],
      ],
    );
    assert.deepEqual(r.skipped, [{ path: path.join(cwd, "CLAUDE.md"), reason: "shadowed" }]);
    fs.rmSync(path.join(path.dirname(root), "AGENTS.md"));
  });

  test("no .git above, or a root at or above home: the cwd's files only", async () => {
    const dir = tmp();
    put(path.join(dir, "AGENTS.md"), "here\n");
    const sub = path.join(dir, "sub");
    fs.mkdirSync(sub);
    put(path.join(sub, "AGENTS.md"), "sub\n");
    const r = await agentsMd({ userHome: tmp() })(new LocalExecutor(sub));
    assert.deepEqual(
      r.files.filter((f) => f.scope === "project").map((f) => f.text),
      ["sub\n"],
    );
    fs.mkdirSync(path.join(dir, ".git"));
    const atHome = await agentsMd({ userHome: dir })(new LocalExecutor(sub));
    assert.deepEqual(
      atHome.files.filter((f) => f.scope === "project").map((f) => f.text),
      ["sub\n"],
    );
  });

  test("the budget fills from the deepest file; what doesn't fit is named, the deepest alone is cut at a newline", async () => {
    const { root, cwd } = repo();
    put(path.join(cwd, "AGENTS.md"), "a".repeat(300) + "\n");
    const r = await agentsMd({ maxBytes: 320, userHome: tmp() })(new LocalExecutor(cwd));
    // 301 bytes, then pkg (10) fits in the 19 left, root (11) does not.
    assert.deepEqual(
      r.files.map((f) => path.relative(root, f.path)),
      [path.join("pkg", "CLAUDE.md"), path.join("pkg", "app", "AGENTS.md")],
    );
    assert.deepEqual(r.skipped, [{ path: path.join(root, "AGENTS.md"), reason: "budget", bytes: 11 }]);
    put(path.join(cwd, "AGENTS.md"), "line one\n".repeat(100));
    const cut = await agentsMd({ maxBytes: 400, userHome: tmp() })(new LocalExecutor(cwd));
    const f = cut.files[0];
    assert.equal(f.truncated, true);
    assert.equal(f.bytes, 900);
    assert.match(f.text, /^(line one\n)+\[truncated: kept \d+ of 900 bytes; read .*AGENTS\.md for the rest\]\n$/);
  });

  test("empty files count as absent; project: false skips the project's", async () => {
    const { cwd } = repo();
    put(path.join(cwd, "AGENTS.md"), "  \n");
    const r = await agentsMd({ userHome: tmp() })(new LocalExecutor(cwd));
    assert.ok(r.skipped.some((s) => s.path === path.join(cwd, "AGENTS.md") && s.reason === "empty"));
    assert.ok(
      r.files.some((f) => f.text === "pkg rules\n"),
      "an empty file doesn't shadow anything above",
    );
    const off = await agentsMd({ project: false, userHome: tmp() })(new LocalExecutor(cwd));
    assert.equal(off.files.length, 0);
    assert.deepEqual(off.skipped, [{ path: path.join(cwd, "AGENTS.md"), reason: "untrusted" }]);
  });
});

describe("files of the kind memory", () => {
  const file = (over) => ({ path: "/m", scope: "user", text: "a fact\n", bytes: 7, hash: "1", ...over });
  const memory = file({ kind: "memory" });

  test("a section of their own after the instructions, which stay as they are without them", () => {
    const rules = file({ path: "/r", text: "a rule\n" });
    const without = renderInstructions({ files: [rules], skipped: [] });
    assert.ok(!without.includes("Memory"));
    const only = renderInstructions({ files: [memory], skipped: [] });
    assert.match(only, /^# Memory\n\n.*not orders[\s\S]*\n\n<memory path="\/m" scope="user">\na fact\n<\/memory>$/);
    assert.equal(renderInstructions({ files: [memory, rules], skipped: [] }), `${without}\n\n${only}`);
  });

  test("an edit is told as memory, not as instructions", async () => {
    let files = [memory];
    const client = fakeClient(() => ({ content: [text("ok")] }));
    const agent = new Agent({ client, cwd: tmp(), tools: [], system: "base", instructions: async () => ({ files, skipped: [] }) });
    await agent.run("one");
    files = [{ ...memory, text: "another fact\n", hash: "2" }];
    await agent.run("two");
    assert.equal(client.requests[1].system, client.requests[0].system);
    const notice = client.requests[1].messages.at(-1).content[1].text;
    assert.match(notice, /^<notice source="instructions">\nMemory changed\. [\s\S]*not orders[\s\S]*another fact/);
    assert.ok(!notice.includes("Instruction files changed"));
    files = [];
    await agent.run("three");
    const gone = client.requests[2].messages.at(-1).content[1].text;
    assert.equal(gone, '<notice source="instructions">\nNo longer apply (deleted or replaced): /m\n</notice>');
  });
});

describe("instructions in a conversation", () => {
  test("loaded once into the system prompt's tail; an edit arrives as a notice; the prefix holds", async () => {
    const { root, cwd } = repo();
    const client = fakeClient(() => ({ content: [text("ok")] }));
    const agent = new Agent({ client, cwd, tools: [], system: "base", instructions: agentsMd({ userHome: tmp() }) });
    await agent.run("one");
    const system = client.requests[0].system;
    assert.match(system, /^base\n\n# Instructions for this project\n/);
    assert.ok(system.indexOf("root rules") < system.indexOf("pkg rules"));
    put(path.join(root, "AGENTS.md"), "root rules, edited\n");
    await agent.run("two");
    await agent.run("three");
    assert.equal(client.requests[1].system, system, "the system prompt never changes");
    const second = client.requests[1].messages.at(-1).content;
    assert.equal(second[0].text, "two");
    assert.match(second[1].text, /^<notice source="instructions">\nInstruction files changed[\s\S]*root rules, edited/);
    assert.equal(typeof client.requests[2].messages.at(-1).content, "string", "no change, no notice");
    assert.deepEqual(
      agent.log.filter((e) => e.type === "instructions").map((e) => e.reason),
      ["start", "change"],
    );

    // Resume: the logged snapshot, byte for byte, even though the file on disk is newer.
    const resumed = new Agent({ client, cwd, tools: [], system: "base", log: agent.log, instructions: agentsMd({ userHome: tmp() }) });
    await resumed.run("four");
    assert.equal(client.requests[3].system, system);
    assert.equal(typeof client.requests[3].messages.at(-1).content, "string");
  });

  test("a deleted file is said to no longer apply; a replay loads nothing", async () => {
    const { cwd } = repo();
    const client = fakeClient(() => ({ content: [text("ok")] }));
    const agent = new Agent({ client, cwd, tools: [], system: "base", instructions: agentsMd({ userHome: tmp() }) });
    await agent.run("one");
    fs.rmSync(path.join(cwd, "..", "CLAUDE.md"));
    await agent.run("two");
    assert.match(client.requests[1].messages.at(-1).content[1].text, /No longer apply \(deleted or replaced\): .*CLAUDE\.md/);
    let loads = 0;
    const replay = new Agent({
      cwd,
      tools: [],
      system: "base",
      replay: { log: agent.log },
      instructions: async () => (loads++, { files: [], skipped: [] }),
      client: fakeClient(() => assert.fail("no API call")),
    });
    await replay.run("one");
    await replay.run("two");
    assert.equal(loads, 0);
    assert.deepEqual(replay.history, agent.history);
  });

  test("a loader that throws doesn't fail the run", async () => {
    const client = fakeClient(() => ({ content: [text("ok")] }));
    const agent = new Agent({
      client,
      tools: [],
      system: "base",
      instructions: async () => {
        throw new Error("disk gone");
      },
    });
    const r = await agent.run("hi");
    assert.equal(r.stopReason, "end_turn");
    assert.equal(client.requests[0].system, "base");
    assert.match(agent.log.find((e) => e.type === "instructions").skipped[0].path, /disk gone/);
  });
});

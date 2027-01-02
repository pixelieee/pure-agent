// Protected paths: which writes always ask, and the texts for the person and the model.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { loadConfig } from "../dist/config/settings.js";
import { matchProtected, protectedDenial, protectedPathsHook, protectedReason } from "../dist/session/protected-paths.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "pure-protected-"));

describe("protected paths", () => {
  test("protected: .git and agent, editor and git-hook config, at any depth, however spelled", () => {
    const cwd = tmp();
    const cases = {
      ".git/hooks/pre-commit": ".git",
      ".git/config": ".git",
      "sub/.git/hooks/x": ".git",
      ".git": ".git",
      "a/../.git/config": ".git",
      "./.GIT/config": ".git",
      ".Git\\hooks\\x": ".git",
      ".git./config": ".git",
      ".git /x": ".git",
      ".git::$DATA/x": ".git",
      ".pure/config.json": ".pure",
      ".agents/skills/x/SKILL.md": ".agents",
      ".mcp.json": ".mcp.json",
      "docs/.mcp.json": ".mcp.json",
      ".claude/settings.json": ".claude",
      ".codex/config.toml": ".codex",
      ".gemini/settings.json": ".gemini",
      ".vscode/tasks.json": ".vscode",
      ".idea/workspace.xml": ".idea",
      ".husky/pre-push": ".husky",
      "lefthook.yml": "lefthook.yml",
      ".pre-commit-config.yaml": ".pre-commit-config.yaml",
      ".envrc": ".envrc",
    };
    for (const [p, name] of Object.entries(cases)) assert.equal(matchProtected(cwd, p)?.name, name, p);
    assert.equal(matchProtected(cwd, "a/../.git/hooks/x").rel, ".git/hooks/x");
  });

  test("not protected: look-alikes and ordinary files", () => {
    const cwd = tmp();
    for (const p of [
      "src/git.ts",
      ".github/workflows/ci.yml",
      ".gitignore",
      ".gitattributes",
      "my.git/x",
      ".envrc.example",
      "docs/.pure.md",
      "README.md",
    ])
      assert.equal(matchProtected(cwd, p), undefined, p);
  });

  test("a link into .git is protected through where it leads", (t) => {
    const cwd = tmp();
    fs.mkdirSync(path.join(cwd, ".git", "hooks"), { recursive: true });
    try {
      fs.symlinkSync(path.join(cwd, ".git", "hooks"), path.join(cwd, "link"), "junction");
    } catch {
      return t.skip("no symlinks here");
    }
    assert.equal(matchProtected(cwd, "link/pre-commit")?.name, ".git");
  });

  test("$PURE_HOME counts when it is inside the working directory; the user's names add to the list", () => {
    const cwd = tmp();
    assert.equal(matchProtected(cwd, "state/config.json", { home: path.join(cwd, "state") })?.name, "state");
    assert.equal(matchProtected(cwd, "state/config.json", { home: tmp() }), undefined);
    assert.equal(matchProtected(cwd, "Makefile", { extra: ["Makefile"] })?.name, "Makefile");
    assert.equal(matchProtected(cwd, "deploy/secrets/x", { extra: ["secrets"] })?.name, "secrets");
  });

  test("memory files are protected wherever pure runs, also in its own folder or in one of a project's there", () => {
    const home = tmp();
    const project = path.join(home, "projects", "x-1");
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(path.join(home, "skills"));
    assert.equal(matchProtected(home, "memory.md", { home })?.name, "pure's own folder");
    assert.equal(matchProtected(home, "projects/x-1/memory.md", { home })?.name, "pure's own folder");
    assert.equal(matchProtected(project, "memory.md", { home })?.name, "projects");
    assert.equal(matchProtected(path.join(home, "skills"), "../Memory.md", { home })?.name, "Memory.md");
    assert.equal(matchProtected(path.join(home, "skills"), "memory.md", { home }), undefined);
    assert.equal(matchProtected(tmp(), "memory.md", { home }), undefined, "a project's own file of that name");
  });

  test("the hook asks for writes only; the texts", async () => {
    const cwd = tmp();
    const hook = protectedPathsHook();
    const run = (name, permission, input) =>
      hook.run({ event: "PreToolUse", agent: "agent", cwd, call: { id: "1", name, input }, tool: { name, permission } });
    const ask = (await run("write", "write", { path: ".git/hooks/pre-commit", content: "x" }))?.ask;
    assert.equal(
      ask,
      ".git/hooks/pre-commit is a protected path (.git): files here can run code or change how pure or other tools behave, so writing them always asks.",
    );
    assert.equal(await run("read", "read", { path: ".git/config" }), undefined);
    assert.equal(await run("shell", "exec", { command: "echo x > .git/hooks/pre-commit" }), undefined, "shell is not covered");
    assert.equal(await run("write", "write", { path: "src/a.ts" }), undefined);
    assert.match(
      protectedDenial(ask),
      /^\.git\/hooks\/pre-commit is a protected path \(\.git\), and nobody can approve writing it .* --allow protected\)\.$/,
    );
    assert.equal(protectedDenial("some hook wants a look"), undefined);
    let off = true;
    const yolo = protectedPathsHook({ off: () => off });
    const write = (h) =>
      h.run({
        event: "PreToolUse",
        agent: "agent",
        cwd,
        call: { id: "1", name: "write", input: { path: ".git/hooks/pre-commit" } },
        tool: { name: "write", permission: "write" },
      });
    assert.equal(await write(yolo), undefined, "off (--yolo): nothing is protected");
    off = false;
    assert.match((await write(yolo))?.ask ?? "", /is a protected path/, "on again when the mode leaves yolo");
    assert.equal(protectedReason({ rel: "a", name: "b" }).startsWith("a is a protected path (b): "), true);
  });

  test("protectedPaths is read from the user's file only", () => {
    const home = tmp();
    const cwd = tmp();
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ protectedPaths: ["Makefile"] }));
    fs.mkdirSync(path.join(cwd, ".pure"));
    fs.writeFileSync(path.join(cwd, ".pure", "config.json"), JSON.stringify({ protectedPaths: [] }));
    const warnings = [];
    assert.deepEqual(loadConfig(home, cwd, (w) => warnings.push(w)).protectedPaths, ["Makefile"]);
    assert.match(warnings.join("\n"), /"protectedPaths" is only read from/);
  });
});

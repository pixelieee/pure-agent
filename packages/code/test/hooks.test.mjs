// Hooks from settings files: Claude Code's format, pure's tool names, approval bound to a hash, session events.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { defaultHookShell, findShell } from "@pure-agent/core";
import { runCommand } from "../dist/commands/index.js";
import { enableHook } from "../dist/config/hook-file.js";
import { aliasMatcher, HookApprovals, hookHash, hookSet, loadHooks, parseHooks, scriptsOf } from "../dist/config/hooks.js";
import { loadConfig } from "../dist/config/settings.js";
import { AgentSession } from "../dist/session/agent-session.js";
import { SessionStore } from "../dist/session/store.js";

const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-hooks-")));
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
};
const node = (script) => [process.execPath, "-e", script];
const input = (event, extra = {}) => ({ event, agent: "agent", cwd: process.cwd(), ...extra });
const signal = () => new AbortController().signal;

describe("hook settings", () => {
  test("Claude Code's format, with its tool names mapped to pure's", () => {
    const warnings = [];
    const defs = parseHooks(
      {
        PreToolUse: [{ matcher: "Bash|Edit|MultiEdit", hooks: [{ type: "command", command: "./guard.sh", timeout: 5 }] }],
        SubagentStop: [{ hooks: [{ type: "command", command: ["node", "x.js"], onFailure: "block", name: "done-check" }] }],
        Notification: [{ hooks: [{ type: "command", command: "say hi" }] }],
        PostToolUse: [
          {
            matcher: "Write",
            hooks: [
              { type: "prompt", prompt: "judge" },
              { type: "command", command: "" },
            ],
          },
        ],
        Stop: [{ matcher: "(", hooks: [{ type: "command", command: "x" }] }],
      },
      "user",
      "cfg.json",
      (m) => warnings.push(m),
    );
    assert.deepEqual(defs, [
      { source: "user", file: "cfg.json", event: "PreToolUse", matcher: "shell|edit", command: "./guard.sh", timeout: 5 },
      { source: "user", file: "cfg.json", event: "SubagentStop", command: ["node", "x.js"], onFailure: "block", name: "done-check" },
    ]);
    assert.equal(warnings.length, 4);
    assert.match(warnings.join("\n"), /"Notification" is not supported/);
    assert.match(warnings.join("\n"), /only "command" hooks/);
    assert.match(warnings.join("\n"), /not a valid regular expression/);
    assert.equal(aliasMatcher("Read|Grep|mcp__x"), "read|grep|mcp__x");
    assert.equal(aliasMatcher("Bash.*"), "Bash.*", "a regex is left as written");
  });

  test("a regular expression that names Claude Code's tool but not pure's is reported, and kept", () => {
    const said = (matcher) => {
      const warnings = [];
      const hooks = { PreToolUse: [{ matcher, hooks: [{ type: "command", command: "x" }] }] };
      assert.equal(parseHooks(hooks, "user", "cfg.json", (m) => warnings.push(m)).length, 1);
      return warnings.join("\n");
    };
    assert.match(said("Bash.*"), /matcher "Bash\.\*" does not name shell, pure's name for Bash$/);
    assert.match(said("^(Edit|MultiEdit)$"), /does not name edit, pure's name for Edit, MultiEdit$/);
    assert.match(said("\\bBash\\b.*"), /does not name shell/);
    const fine = ["Bash", "Bash|Edit", "*", ".*", "(shell|Bash)", "mcp__.*", "mcp__Read.*", "^(?!read|grep|glob|ls).*$", "(?!Bash$).*"];
    for (const matcher of fine) assert.equal(said(matcher), "", matcher);
    assert.match(said(`${"(".repeat(12)}.*${")*".repeat(12)}Bash`), /does not name shell/, "by its text, however long it would take to run");
  });

  test("on Windows a command that bash reads as another one is reported, and kept", { skip: defaultHookShell() !== "bash" }, () => {
    const warnings = [];
    const parse = (hook) => parseHooks({ Stop: [{ hooks: [{ type: "command", ...hook }] }] }, "user", "cfg.json", (m) => warnings.push(m));
    assert.equal(parse({ command: "node hooks\\guard.js", onFailure: "block" }).length, 1);
    assert.match(
      warnings.join("\n"),
      /^cfg\.json: hooks\.Stop\[0\]\.hooks\[0\] fails instead of running: bash drops the backslashes.*"shell": "powershell"/,
    );
    for (const hook of [{ command: "node hooks\\guard.js", shell: "powershell" }, { command: ["node", "hooks\\guard.js"] }]) parse(hook);
    assert.equal(warnings.length, 1);
  });

  test("an approval covers the shell that a command runs in", () => {
    const project = tmp();
    const hash = (command, shell) => hookHash({ source: "project", file: "x", event: "Stop", command, ...(shell ? { shell } : {}) }, project);
    const shell = defaultHookShell();
    for (const named of ["sh", "bash", "powershell", "cmd"]) assert.notEqual(hash("x"), hash("x", named), `${named}, by default ${shell}`);
    assert.equal(hash(["x"]), hash(["x"]));
  });

  test("user, project and Claude Code files are read apart; hooks never merge into the settings", () => {
    const home = tmp();
    const project = tmp();
    const hook = (command) => ({ hooks: { Stop: [{ hooks: [{ type: "command", command }] }] } });
    write(path.join(home, "config.json"), { model: "m", ...hook("user.sh") });
    write(path.join(project, ".pure", "config.json"), hook("project.sh"));
    write(path.join(project, ".claude", "settings.json"), hook("claude.sh"));
    const defs = loadHooks(home, project);
    assert.deepEqual(
      defs.map((d) => [d.source, d.command]),
      [
        ["user", "user.sh"],
        ["project", "project.sh"],
        ["claude", "claude.sh"],
      ],
    );
    const warnings = [];
    assert.deepEqual(
      loadConfig(home, project, (m) => warnings.push(m)),
      { model: "m" },
    );
    assert.deepEqual(warnings, []);
  });
});

test("the first example of the docs runs as written", { skip: findShell().name !== "bash" }, async () => {
  const [home, project] = [tmp(), tmp()];
  const guard = path.join(project, ".claude", "hooks", "guard.sh");
  write(guard, '#!/bin/sh\ncase "$(cat)" in *"rm -rf"*) echo "not that" >&2; exit 2;; esac\n');
  fs.chmodSync(guard, 0o755);
  const command = '"$CLAUDE_PROJECT_DIR"/.claude/hooks/guard.sh';
  write(path.join(home, "config.json"), { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] } });
  const approvals = new HookApprovals(path.join(home, "hook-approvals.json"));
  const [hook] = hookSet(loadHooks(home, project), { home, projectDir: project, approvals }).hooks;
  const run = (command) => hook.run(input("PreToolUse", { call: { id: "t1", name: "shell", input: { command } } }), signal());
  assert.deepEqual(await run("rm -rf build"), { block: "not that" });
  assert.equal(await run("ls"), undefined);
});

describe("approval", () => {
  test("project hooks run once approved; an edit to the hook or its script needs approving again", async () => {
    const home = tmp();
    const project = tmp();
    write(path.join(project, "check.mjs"), `console.log("checked")`);
    const hooks = { UserPromptSubmit: [{ hooks: [{ type: "command", command: ["node", "check.mjs"] }] }] };
    write(path.join(project, ".pure", "config.json"), { hooks });
    const defs = parseHooks(hooks, "project", "p", () => {});
    const approvals = new HookApprovals(path.join(home, "hook-approvals.json"));
    const set = hookSet(defs, { home, projectDir: project, approvals });
    assert.equal(set.status(defs[0]), "pending");
    assert.equal(await set.hooks[0].run(input("UserPromptSubmit", { prompt: "x" }), signal()), undefined, "not run before approval");
    set.approve([set.id(defs[0])]);
    assert.equal(set.status(defs[0]), "runs");
    assert.deepEqual(await set.hooks[0].run(input("UserPromptSubmit", { prompt: "x" }), signal()), { context: "checked" });

    write(path.join(project, "check.mjs"), `console.log("changed")`);
    assert.equal(set.status(defs[0]), "pending", "the script changed");
    const before = hookHash(defs[0], project);
    assert.notEqual(hookHash({ ...defs[0], timeout: 9 }, project), before);
    if (process.platform !== "win32") assert.equal(fs.statSync(approvals.file).mode & 0o777, 0o600);

    const trusted = hookSet(defs, { home, projectDir: project, approvals, trust: true });
    assert.equal(trusted.status(defs[0]), "runs");
  });

  test("revoke() takes an approval back, also one of --trust-hooks; what is edited later waits then", () => {
    const [home, project] = [tmp(), tmp()];
    const hooks = (...commands) => ({ Stop: [{ hooks: commands.map((command) => ({ type: "command", command })) }] });
    write(path.join(project, "a.sh"), "one");
    const defs = parseHooks(hooks("sh a.sh", "exit 0"), "project", "p", () => {});
    const approvals = new HookApprovals(path.join(home, "a.json"));
    const set = hookSet(defs, { home, projectDir: project, approvals });
    const states = (s) => defs.map((d) => s.status(d));
    approvals.approve(
      project,
      defs.map((d) => set.id(d)),
    );
    approvals.approve("/another", ["x"]);
    set.revoke([set.id(defs[1])]);
    assert.deepEqual(states(set), ["runs", "pending"]);
    assert.equal(approvals.has("/another", "x"), true);
    assert.throws(() => set.revoke(["x"]), /not taken back: this is not, or no longer, here/);

    const trusting = hookSet(defs, { home, projectDir: project, approvals: new HookApprovals(path.join(home, "b.json")), trust: true });
    trusting.revoke([trusting.id(defs[1])]);
    assert.deepEqual(states(trusting), ["runs", "pending"]);
    write(path.join(project, "a.sh"), "two");
    assert.deepEqual(states(trusting), ["pending", "pending"]);
  });

  test("a project's hook that its file turns off is off; an approval of it does not cover it turned on", () => {
    const project = tmp();
    const [on, off] = [true, false].map(
      (enabled) => parseHooks({ Stop: [{ hooks: [{ type: "command", command: "exit 0", enabled }] }] }, "project", "p", () => {})[0],
    );
    const set = hookSet([on, off], { home: tmp(), projectDir: project, approvals: new HookApprovals(path.join(tmp(), "a.json")) });
    assert.deepEqual([set.status(on), set.status(off)], ["pending", "off"]);
    assert.notEqual(set.id(on), set.id(off));
    assert.throws(() => enableHook(tmp(), set.id(on), false), /this hook is not, or no longer, in/, "only the user's own are written");
  });

  test("the same hook in the user's file and in the project's has two ids", () => {
    const raw = { Stop: [{ hooks: [{ type: "command", command: "exit 0" }] }] };
    const defs = ["user", "project"].map((source) => parseHooks(raw, source, "p", () => {})[0]);
    const set = hookSet(defs, { home: tmp(), projectDir: tmp(), approvals: new HookApprovals(path.join(tmp(), "a.json")) });
    assert.notEqual(set.id(defs[0]), set.id(defs[1]));
  });

  test("refresh(): of two equal hooks, one on and one off, the one that is on is the one that was changed or turned off", async () => {
    const home = tmp();
    const file = path.join(home, "config.json");
    const guard = (exit, more) => ({ type: "command", command: node(`process.exit(${exit})`), ...more });
    const save = (...hooks) => write(file, { hooks: { PreToolUse: [{ hooks }] } });
    const off = { enabled: false };
    for (const [before, now, refuses] of [
      [[guard(2), guard(2, off)], [guard(0), guard(2, off)], true], // changed: a running task keeps it as it was
      [[guard(2, off), guard(2)], [guard(2), guard(2, off)], true], // in the other order
      [[guard(2)], [guard(2, off), guard(2)], true], // one more that is off
      [[guard(2), guard(2, off)], [guard(2, off), guard(2, off)], false], // turned off
      [[guard(2), guard(2, off)], [guard(2, off)], false], // taken out
    ]) {
      save(...before);
      const set = hookSet(loadHooks(home, home), { home, projectDir: home, approvals: new HookApprovals(path.join(home, "a.json")) });
      const running = set.hooks;
      save(...now);
      set.refresh();
      const said = await Promise.all(running.map((h) => h.run(input("PreToolUse", { call: { id: "1", name: "shell", input: {} } }), signal())));
      assert.equal(
        said.some((r) => r?.block !== undefined),
        refuses,
        JSON.stringify(now),
      );
    }
  });

  test("revoke() leaves no approval of an earlier version, which would run again when it comes back", () => {
    const [home, project] = [tmp(), tmp()];
    const script = path.join(project, "a.sh");
    write(script, "one");
    const defs = parseHooks({ Stop: [{ hooks: [{ type: "command", command: "sh a.sh" }] }] }, "project", "p", () => {});
    const approvals = new HookApprovals(path.join(home, "a.json"));
    const set = hookSet(defs, { home, projectDir: project, approvals });
    approvals.approve(project, [set.id(defs[0])]);
    write(script, "two");
    assert.equal(set.status(defs[0]), "pending");
    approvals.approve(project, [set.id(defs[0])]);
    set.revoke([set.id(defs[0])]);
    write(script, "one");
    assert.equal(set.status(defs[0]), "pending");
  });

  test("an approval holds for the directory, however Windows spells it, and so does taking it back", { skip: process.platform !== "win32" }, () => {
    const file = path.join(tmp(), "a.json");
    const approvals = new HookApprovals(file);
    write(file, JSON.stringify({ version: 1, projects: { "C:\\Work\\App": ["old"], "D:\\other": ["o"] } }));
    approvals.approve("c:\\work\\app", ["new"]);
    assert.deepEqual(
      ["old", "new"].map((h) => approvals.has("C:\\work\\App", h)),
      [true, true],
    );
    approvals.keep("C:\\WORK\\App", []);
    assert.deepEqual(
      [approvals.has("C:\\Work\\App", "old"), approvals.has("c:\\work\\app", "new"), approvals.has("D:\\other", "o")],
      [false, false, true],
    );
  });

  test("approve() takes the ids of what was shown, and refuses them all when one has changed since", () => {
    const [home, project] = [tmp(), tmp()];
    const file = path.join(project, ".pure", "config.json");
    const hooks = (...commands) => ({ hooks: { Stop: [{ hooks: commands.map((command) => ({ type: "command", command })) }] } });
    write(path.join(project, "a.sh"), "one");
    write(file, hooks("sh a.sh", "sh b.sh"));
    write(path.join(home, "config.json"), hooks("mine"));
    const defs = loadHooks(home, project);
    const set = hookSet(defs, { home, projectDir: project, approvals: new HookApprovals(path.join(home, "a.json")) });
    const states = () => defs.map((d) => set.status(d));
    const active = () => set.hooks.map((hook) => hook.active?.());
    assert.deepEqual(active(), [true, false, false], "asked before the matcher");
    const [mine, a, b] = defs.map((d) => set.id(d));
    write(path.join(project, "a.sh"), "two");
    assert.throws(() => set.approve([b, a]), /is not, or no longer, what waits for approval/);
    for (const id of [mine, hookHash(defs[0], project)])
      assert.throws(() => set.approve([id]), /is not, or no longer/, "a user's hook takes no approval");
    write(file, hooks("sh a.sh"));
    assert.throws(() => set.approve([b]), /config\.json has changed since pure read it/);
    assert.deepEqual(states(), ["runs", "pending", "pending"]);
    set.approve([set.id(defs[1])]);
    assert.deepEqual(states(), ["runs", "runs", "pending"]);
    assert.deepEqual(active(), [true, true, false]);
  });

  test("/hooks lists the whole of each hook; approve takes what was listed, and lists again what has changed", async () => {
    const [home, cwd] = [tmp(), tmp()];
    const long = `sh check.sh ${"x".repeat(200)} end`;
    const command = ["node", "a b.mjs"];
    const entry = (hook) => ({ matcher: "shell", hooks: [{ type: "command", ...hook }] });
    write(path.join(cwd, "check.sh"), "one");
    const settings = { hooks: { PreToolUse: [entry({ command: long, shell: "bash", timeout: 9, onFailure: "block" }), entry({ command })] } };
    write(path.join(cwd, ".pure", "config.json"), settings);
    const set = hookSet(loadHooks(home, cwd), { home, projectDir: cwd, approvals: new HookApprovals(path.join(home, "a.json")) });
    const lines = [];
    const out = { print: (...l) => lines.push(...l), note: (t) => lines.push(`note: ${t}`) };
    const ctx = { hooks: set, session: { agent: { executor: { cwd } } } };
    const run = async (arg) => ((lines.length = 0), await runCommand(ctx, out, "hooks", arg), lines.join("\n"));
    const states = () => set.defs.map((d) => set.status(d));

    const listed = await run("");
    for (const part of [`command: ${long}`, 'command: ["node","a b.mjs"]', "matcher: shell", "shell: bash", "timeout: 9", "onFailure: block"])
      assert.ok(listed.includes(part), part);
    assert.ok(listed.includes(`scripts: ${JSON.stringify([path.join(cwd, "check.sh")])}`));

    write(path.join(cwd, "check.sh"), "two");
    const again = await run("approve");
    assert.match(again, /note: nothing is approved yet/);
    assert.ok(again.includes(long), "listed as it is now");
    assert.deepEqual(states(), ["pending", "pending"]);
    assert.match(await run("approve"), /note: approved 2 project hooks; they run from now on/);
    assert.deepEqual(states(), ["runs", "runs"]);
    assert.match(await run("approve"), /note: no project hooks wait for approval/);
  });

  test("/hooks shows the shell of a hook that names none, where there is a choice", async () => {
    const [home, cwd] = [tmp(), tmp()];
    write(path.join(home, "config.json"), { hooks: { Stop: [{ hooks: ["x", ["x"]].map((command) => ({ type: "command", command })) }] } });
    const set = hookSet(loadHooks(home, cwd), { home, projectDir: cwd, approvals: new HookApprovals(path.join(home, "a.json")) });
    const lines = [];
    await runCommand({ hooks: set, session: { agent: { executor: { cwd } } } }, { print: (...l) => lines.push(...l), note: () => {} }, "hooks", "");
    const shell = defaultHookShell();
    assert.deepEqual(lines.join("\n").match(/defaultShell: \w+/g), shell ? [`defaultShell: ${shell}`] : null, "of the string only");
  });

  test("the files a command names are found, however it is written", () => {
    const repo = tmp();
    const project = path.join(repo, "app");
    fs.mkdirSync(path.join(repo, ".git"));
    for (const f of [
      "a.sh",
      "b.sh",
      "tool.exe",
      "guard.js",
      "my dir/c d.sh",
      ".claude/hooks/guard.sh",
      "tools/index.mjs",
      "hooks/mod.py",
      "..odd.sh",
      "~+/b.sh",
      "bin/a.sh",
    ])
      write(path.join(project, f), "x");
    write(path.join(project, "lib", "package.json"), { main: "go" });
    write(path.join(project, "lib", "go.js"), "x");
    write(path.join(repo, "shared.sh"), "x");
    const found = (command) => scriptsOf(command, project).map((f) => path.relative(project, f).replaceAll("\\", "/"));
    const guard = [".claude/hooks/guard.sh"];
    for (const [command, files] of [
      ['"$CLAUDE_PROJECT_DIR"/.claude/hooks/guard.sh', guard],
      ['"$CLAUDE_PROJECT_DIR/.claude/hooks/guard.sh"', guard],
      [`\${CLAUDE_PROJECT_DIR:-.}/.claude/hooks/guard.sh`, guard],
      ["$env:CLAUDE_PROJECT_DIR/.claude/hooks/guard.sh", guard],
      ["%CLAUDE_PROJECT_DIR%/.claude/hooks/guard.sh", guard],
      ["$(git rev-parse --show-toplevel)/.claude/hooks/guard.sh", guard],
      ["cd .claude/hooks && ./guard.sh", guard],
      ["~+/a.sh", ["a.sh"]],
      ["cd ~+/lib && node .", ["lib/go.js", "lib/package.json"]],
      ["sh /proc/self/cwd/a.sh", ["a.sh"]],
      ["sh /proc/$$/cwd/a.sh", ["a.sh"]],
      ["cd bin && sh ~+/a.sh", ["a.sh", "bin/a.sh"]],
      ["cd bin && sh /proc/self/cwd/a.sh", ["a.sh", "bin/a.sh"]],
      ['sh "~+/b.sh"', ["b.sh", "~+/b.sh"]], // in quotes it is a folder of that name
      ["./a.sh; echo done", ["a.sh"]],
      ["(./a.sh)", ["a.sh"]],
      ["./a.sh|cat", ["a.sh"]],
      ["sh <a.sh", ["a.sh"]],
      ["& {./a.sh}", ["a.sh"]],
      ['sh "./a".sh', ["a.sh"]],
      ["FOO=1 ./a.sh &&./b.sh", ["a.sh", "b.sh"]],
      [
        ["sh", "-c", "./a.sh && ./b.sh"],
        ["a.sh", "b.sh"],
      ],
      ["sh my\\ dir/c\\ d.sh", ["my dir/c d.sh"]],
      [["sh", "my dir/c d.sh"], ["my dir/c d.sh"]],
      ["node ./guard", ["guard.js"]],
      [["./tool"], ["tool.exe"]],
      ["node --require=./guard.js -e 0", ["guard.js"]],
      ["node -r./guard.js -e 0", ["guard.js"]],
      ["node tools", ["tools/index.mjs"]],
      ["node ./lib", ["lib/go.js", "lib/package.json"]],
      ["python -m hooks.mod", ["hooks/mod.py"]],
      ["./..odd.sh", ["..odd.sh"]],
      ["../shared.sh", ["../shared.sh"]],
      ["npx prettier --check .", []],
      ["./hooks/*.sh", []],
      ["npm test", []],
      ["PATH=./my\\ dir:$PATH 'c d'", ["my dir/c d.sh"]],
      ["powershell -File:./guard.js", ["guard.js"]],
      ["node -e \"process.exit('a/b'.split('/').length)\"", []],
    ])
      assert.deepEqual(found(command), files, JSON.stringify(command));
  });

  test("Windows: a path as Git Bash writes it is found", { skip: process.platform !== "win32" }, () => {
    const project = tmp();
    write(path.join(project, "a.sh"), "x");
    const bash = project.replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`).replaceAll("\\", "/");
    for (const command of [`${bash}/a.sh`, `sh "${bash}/a.sh"`, `cd ${bash} && ./a.sh`, `/cygdrive${bash}/a.sh`])
      assert.deepEqual(scriptsOf(command, project), [path.join(project, "a.sh")], command);
  });

  test("a project's hook that is too long, or names too much, to check is ignored with a warning", () => {
    const home = tmp();
    const project = tmp();
    const words = (n) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
    for (let i = 0; i < 40; i++) fs.mkdirSync(path.join(project, `d${i}`));
    const dirs = Array.from({ length: 40 }, (_, i) => `d${i}`).join(" ");
    const commands = [words(50_000), `${dirs} ${words(1500)}`, "${PWD-".repeat(1600), "echo fine"];
    const hooks = { Stop: commands.map((command) => ({ hooks: [{ type: "command", command }] })) };
    write(path.join(project, ".pure", "config.json"), { hooks });
    const said = [];
    const defs = loadHooks(home, project, (m) => said.push(m));
    assert.deepEqual(
      defs.map((d) => d.command.length),
      [9600, 9],
    );
    assert.match(said.join("\n"), /a Stop hook is ignored: the command is longer than 10000 .*\n.*names too much to check/);
  });

  test("a hook that names too much by now has no id, and does not keep the others from being approved", async () => {
    const [home, project] = [tmp(), tmp()];
    const dirs = Array.from({ length: 40 }, (_, i) => `d${i}`);
    const many = [...dirs, ...Array.from({ length: 1500 }, (_, i) => `w${i}`)].join(" ");
    const hooks = { Stop: [many, "echo"].map((command) => ({ hooks: [{ type: "command", command }] })) };
    write(path.join(project, ".pure", "config.json"), { hooks });
    const set = hookSet(loadHooks(home, project), { home, projectDir: project, approvals: new HookApprovals(path.join(home, "a.json")) });
    for (const d of dirs) fs.mkdirSync(path.join(project, d));
    const [big, small] = set.defs.map((d) => set.id(d));
    assert.equal(big, undefined);
    assert.match(small, /^[0-9a-f]{64}$/);
    const lines = [];
    const out = { print: (...l) => lines.push(...l), note: (l) => lines.push(l) };
    const ctx = { hooks: set, session: { agent: { executor: { cwd: project } } } };
    for (const arg of ["", "approve"]) await runCommand(ctx, out, "hooks", arg);
    assert.equal(lines.join("\n").match(/names too much to check by now, so it can't be approved/g).length, 1);
    assert.deepEqual(
      set.defs.map((d) => set.status(d)),
      ["pending", "runs"],
    );
    await runCommand(ctx, out, "hooks", "approve");
    assert.match(lines.at(-1), /^nothing to approve: the hooks that wait name too much to check/);
  });

  test("Windows: the files of a project on a drive that stands for another directory are covered", { skip: process.platform !== "win32" }, (t) => {
    const project = tmp();
    write(path.join(project, "a.sh"), "x");
    const real = fs.realpathSync.native;
    t.mock.method(fs.realpathSync, "native", (p) => real(/^Q:/i.test(p) ? path.join(project, p.slice(2)) : p));
    assert.deepEqual(scriptsOf("./a.sh", "Q:\\"), [path.join(project, "a.sh")]);
  });

  test("Windows: a path on another machine is not looked at", { skip: process.platform !== "win32" }, (t) => {
    const project = tmp();
    write(path.join(project, "package.json"), { main: "//host.invalid/share/x" });
    const asked = [];
    for (const [on, name] of [
      [fs.realpathSync, "native"],
      [fs, "readdirSync"],
    ]) {
      const real = on[name];
      t.mock.method(on, name, (p, ...rest) => (/^[\\/]{2}/.test(p) ? asked.push(p) : real(p, ...rest)));
    }
    for (const command of ["\\\\host.invalid\\share\\x.sh", "node . --f=//host.invalid/share/x file:////host.invalid/share/x"])
      scriptsOf(command, project);
    assert.deepEqual(asked, []);
  });

  test("an edit to a script named behind a quoted variable needs approving again, also in a new process", () => {
    const home = tmp();
    const project = tmp();
    const script = path.join(project, ".claude", "hooks", "guard.sh");
    write(script, "exit 0");
    write(path.join(project, ".pure", "config.json"), {
      hooks: { Stop: [{ hooks: [{ type: "command", command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/guard.sh' }] }] },
    });
    const open = () => hookSet(loadHooks(home, project), { home, projectDir: project, approvals: new HookApprovals(path.join(home, "a.json")) });
    const first = open();
    first.approve([first.id(first.defs[0])]);
    assert.equal(open().status(first.defs[0]), "runs");
    write(script, "exit 1");
    assert.equal(open().status(first.defs[0]), "pending");
  });

  test("what is approved is each file by itself: text moved from one to another changes it", () => {
    const project = tmp();
    const def = { source: "project", file: "f", event: "Stop", command: "node a.js b.js" };
    write(path.join(project, "a.js"), "one\0b.js\0two");
    write(path.join(project, "b.js"), "three");
    const before = hookHash(def, project);
    write(path.join(project, "a.js"), "one");
    write(path.join(project, "b.js"), "two\0b.js\0three");
    assert.notEqual(hookHash(def, project), before);
  });

  test("/hooks says which files an approval covers, or that it covers none", async () => {
    const project = tmp();
    write(path.join(project, "a.sh"), "x");
    const group = (command, matcher = "") => ({ matcher, hooks: [{ type: "command", command }] });
    const defs = parseHooks({ PreToolUse: [group("./a.sh"), group("npm test", "a|\x1b]0;x")] }, "project", "p", () => {});
    const set = hookSet(defs, { home: tmp(), projectDir: project, approvals: new HookApprovals(path.join(tmp(), "a.json")) });
    const lines = [];
    const ctx = { hooks: set, session: { agent: { executor: { cwd: project } } } };
    await runCommand(ctx, { print: (...l) => lines.push(...l) }, "hooks", "");
    const text = lines.join("\n");
    assert.ok(text.includes(`scripts: ${JSON.stringify([path.join(project, "a.sh")])}`));
    assert.equal(text.match(/names no file of the project: a later change to what it runs is not noticed/g).length, 1);
    assert.doesNotMatch(text, /\x1b|scripts: \[\]/);
  });

  test("user hooks run; Claude Code hooks are listed and never run", async () => {
    const home = tmp();
    const approvals = new HookApprovals(path.join(home, "a.json"));
    const user = parseHooks({ Stop: [{ hooks: [{ type: "command", command: "x" }] }] }, "user", "u", () => {});
    const claude = parseHooks({ Stop: [{ hooks: [{ type: "command", command: "x" }] }] }, "claude", "c", () => {});
    const set = hookSet([...user, ...claude], { home, projectDir: tmp(), approvals });
    assert.equal(set.status(user[0]), "runs");
    assert.equal(set.status(claude[0]), "listed");
    assert.equal(set.hooks.length, 1);
  });

  test("hook commands get the project directory, Claude Code's stdin fields, and a depth marker", async () => {
    const project = tmp();
    const script = `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log([process.env.CLAUDE_PROJECT_DIR,process.env.PURE_HOOK_DEPTH,j.session_id,process.cwd()].join("|"))})`;
    const defs = parseHooks({ SessionStart: [{ hooks: [{ type: "command", command: node(script) }] }] }, "user", "u", () => {});
    const set = hookSet(defs, {
      home: tmp(),
      projectDir: project,
      approvals: new HookApprovals(path.join(tmp(), "a.json")),
      fields: () => ({ session_id: "s1" }),
    });
    const r = await set.hooks[0].run(input("SessionStart", { source: "startup" }), signal());
    assert.equal(r.context, [project, "1", "s1", project].join("|"));
  });

  test("Stop hooks are for the main agent, SubagentStop hooks for sub-agents", async () => {
    const defs = parseHooks(
      {
        Stop: [{ hooks: [{ type: "command", command: node(`process.stderr.write("main");process.exit(2)`) }] }],
        SubagentStop: [{ hooks: [{ type: "command", command: node(`process.stderr.write("sub");process.exit(2)`) }] }],
      },
      "user",
      "u",
      () => {},
    );
    const set = hookSet(defs, { home: tmp(), projectDir: tmp(), approvals: new HookApprovals(path.join(tmp(), "a.json")) });
    const fire = (agent) => Promise.all(set.hooks.map((h) => h.run(input("Stop", { agent, stopHookActive: false }), signal())));
    assert.deepEqual(await fire("agent"), [{ block: "main" }, undefined]);
    assert.deepEqual(await fire("agent/explore#1"), [undefined, { block: "sub" }]);
  });
});

describe("hooks in a session", () => {
  const provider = {
    name: "fake",
    async sample(req) {
      const summary = /compact the conversation so far/i.test(JSON.stringify(req.messages.at(-1)));
      return {
        id: `m${req.messages.length}`,
        type: "message",
        role: "assistant",
        model: req.model,
        content: [{ type: "text", text: summary ? "## Goal\nSummary\n## Progress\n## Next Steps" : "x".repeat(4000) }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    },
  };
  const make = (hooks) => {
    const cwd = tmp();
    return new AgentSession({
      agent: { cwd, tools: [], hooks },
      provider: "openai",
      api: provider,
      providerWhy: "test",
      model: "m1",
      effort: "high",
      compat: false,
      env: {},
      store: new SessionStore(tmp(), cwd),
    });
  };

  async function compactableSession(matcher) {
    const seen = [];
    const session = make([
      {
        event: "SessionStart",
        matcher,
        run({ source }) {
          seen.push(source);
          if (source === "compact") return { context: "Keep the release notes." };
          if (source === "resume") return { context: "Resumed from disk." };
        },
      },
    ]);
    session.newSession();
    await session.stream("one").result;
    await session.stream("two").result;
    return { session, seen };
  }

  for (const change of ["model", "provider", "effort"]) {
    function reconfigure(session, t) {
      if (change === "provider") {
        session.providers.local = { api: "chat", baseURL: "http://127.0.0.1:9/v1" };
        session.switchModel("local/m2");
        t.mock.method(session.agent.provider, "sample", provider.sample);
      } else if (change === "model") session.switchModel("m2");
      else session.setEffort("low");
    }

    test(`SessionStart adds context on each compact after changing the ${change}`, async (t) => {
      const { session, seen } = await compactableSession();
      reconfigure(session, t);
      await session.compact();
      assert.deepEqual(seen, ["startup", "compact"]);
      assert.match(JSON.stringify(session.agent.history), /Keep the release notes/);
      await session.stream("three").result;
      await session.compact();
      assert.deepEqual(seen, ["startup", "compact", "compact"]);
    });

    test(`a compact|resume matcher skips resume when changing the ${change} after compaction`, async (t) => {
      const { session, seen } = await compactableSession("compact|resume");
      await session.compact();
      reconfigure(session, t);
      await session.stream("three").result;
      assert.deepEqual(seen, ["compact"]);
      assert.doesNotMatch(JSON.stringify(session.agent.history), /Resumed from disk/);
    });
  }

  test("compacting before the first resumed turn leaves SessionStart resume pending across a model switch", async () => {
    const { session, seen } = await compactableSession();
    session.save();
    await session.resume(session.store.find(session.id));
    await session.compact();
    session.switchModel("m2");
    await session.stream("three").result;
    assert.deepEqual(seen, ["startup", "compact", "resume"]);
  });

  test("a first task interrupted before SessionStart returned leaves it to the next, also after a switch", async () => {
    for (const running of [false, true])
      for (const change of ["model", "effort"]) {
        const label = `${change}, hook ${running ? "running" : "not started"}`;
        const seen = [];
        let first;
        const session = make([
          {
            event: "SessionStart",
            matcher: "startup",
            run({ source }) {
              seen.push(source);
              if (session.agent !== interrupted) return { context: "Repo facts." };
              first.send({ type: "interrupt" });
              return new Promise(() => {});
            },
          },
        ]);
        const interrupted = session.agent;
        session.newSession();
        first = session.stream("one");
        if (!running) first.send({ type: "interrupt" });
        assert.equal((await first.result).stopReason, "interrupted", label);
        if (change === "model") session.switchModel("m2");
        else session.setEffort("low");
        await session.stream("two").result;
        assert.match(JSON.stringify(session.agent.history), /Repo facts/, label);
        session.switchModel("m3");
        await session.stream("three").result;
        assert.deepEqual(seen, running ? ["startup", "startup"] : ["startup"], label);
      }
  });

  test("SessionStart fires once per conversation, even across a model switch; SessionEnd on /new and exit", async () => {
    const seen = [];
    const session = make([
      { event: "SessionStart", run: (i) => void seen.push(`start:${i.source}`) },
      { event: "SessionEnd", run: (i) => void seen.push(`end:${i.reason}`) },
    ]);
    session.newSession();
    await session.agent.run("one");
    session.switchModel("m2");
    await session.agent.run("two");
    await session.reset();
    await session.agent.run("three");
    await session.end("exit");
    assert.deepEqual(seen, ["start:startup", "end:clear", "start:startup", "end:exit"]);
  });
});

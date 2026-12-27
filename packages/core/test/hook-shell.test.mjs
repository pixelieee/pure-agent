import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { commandHook, defaultHookShell, findShell } from "@pure-agent/core";
import { maybeUnreadable, whatItMissed } from "../dist/hook-shell.js";
import { dispatch } from "../dist/hooks.js";

describe("the shell of a hook's string command", () => {
  const call = { id: "t1", name: "shell", input: { command: "rm -rf /" } };

  test("a string command runs in the shell", async () => {
    const r = await commandHook({ command: "echo hello" })(
      { event: "UserPromptSubmit", agent: "agent", cwd: process.cwd(), prompt: "x" },
      new AbortController().signal,
    );
    assert.deepEqual(r, { context: "hello" });
  });

  test("a string command is one for sh on every platform where there is a bash", { skip: findShell().name !== "bash" }, async () => {
    const run = (spec) =>
      commandHook({ command: `[ "$A" = "x y" ] && echo "no $A" >&2; exit 2`, env: { A: "x y" }, ...spec })(
        { event: "PreToolUse", agent: "agent", cwd: process.cwd(), call },
        new AbortController().signal,
      );
    for (const shell of [undefined, "sh", "bash"]) assert.deepEqual(await run(shell ? { shell } : {}), { block: "no x y" }, String(shell));
  });

  test("what bash says when it cannot read a command comes last", () => {
    const error = "pure-hook: eval: line 1: syntax error near unexpected token `&'\npure-hook: eval: line 1: `&'\n";
    const german = "pure-hook: eval: Zeile 1: Syntaxfehler\n";
    for (const said of [error, german, `pure-hook: warning: setlocale: LC_ALL: cannot change locale\n${error}`])
      assert.ok(maybeUnreadable(2, said), said);
    assert.ok(!maybeUnreadable(1, error));
    const others = ["", "not that", "pure-hook: line 1: x: command not found\n", "bash: -c: line 1: syntax error\n", `${error}not that\n`];
    for (const said of others) assert.ok(!maybeUnreadable(2, said), said);
  });

  test("what bash did not have is read from its own lines, in the language that it speaks", () => {
    const languages = [
      (line) => [`${line} NAME: command not found`, `${line} NAME: No such file or directory`, `${line} NAME: unbound variable`],
      (line) => [
        `${line.replace("line", "Zeile")} NAME: Kommando nicht gefunden.`,
        `${line.replace("line", "Zeile")} NAME: Datei oder Verzeichnis nicht gefunden`,
        `${line.replace("line", "Zeile")} NAME ist nicht gesetzt.`,
      ],
      (line) => [`${line} NAME： 未找到命令`, `${line} NAME: 没有那个文件或目录`, `${line} NAME: 未绑定的变量`],
    ];
    for (const says of languages) {
      const said = (which, name, line = 1) => `${says(`pure-hook: line ${line}:`)[which].replace("NAME", () => name)}\n`;
      const none = "pure_sample_of_none";
      const sample = `+ eval 'echo $${none}'\n${said(0, none)}${said(1, `./${none}`)}${said(2, none)}`;
      const missed = (stderr, command = "x") => whatItMissed(command, stderr, sample);
      for (const name of ["LASTEXITCODE", "x", "1", "a[0]"]) assert.deepEqual(missed(`before ${said(2, name, 12)}after\n`), { variable: name });
      assert.deepEqual(missed(said(2, "$1")), { variable: "1" });
      for (const name of ["gc", "some text", '{"a": 1}']) assert.deepEqual(missed(`before ${said(0, name, 12)}after\n`), { command: name });
      assert.deepEqual(missed(said(0, "gc") + said(2, "x")), { variable: "x" }, "where the shell ended");
      assert.deepEqual(missed(said(0, "gc"), "gc x || true"), {});
      assert.deepEqual(missed(said(0, "gc"), "gc x | node -e 'a || b'"), { command: "gc" });
      assert.deepEqual(missed(said(1, "a/b"), "'a/b' | node x"), { command: "a/b" });
      for (const command of ["cat < a/b", "cat < 'a/b' | node x", "'a/b' || node x"]) assert.deepEqual(missed(said(1, "a/b"), command), {}, command);
      for (const other of ["./guard.sh", "bash"])
        for (const which of [0, 1, 2]) assert.deepEqual(missed(said(which, "x").replace("pure-hook", other), "'x' | y"), {}, other);
      assert.deepEqual(whatItMissed("x", said(2, "x"), ""), {});
      assert.deepEqual(whatItMissed("x", said(2, "x"), said(2, none)), { variable: "x" }, "where a missing command is dealt with");
    }
  });

  describe("on Windows a string hook that names no shell", { skip: defaultHookShell() !== "bash" }, () => {
    const script = (code) => `'${process.execPath}' -e '${code}'`;
    /** Refuses, when it gets its input. */
    const guard = script('if (require("fs").readFileSync(0, "utf8")) { console.error("no"); process.exitCode = 2; }');
    const json = script('console.log(JSON.stringify({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "no" } }))');
    const input = { event: "PreToolUse", agent: "agent", cwd: process.cwd(), call };
    const run = (command, more) => commandHook({ command, ...more })(input, new AbortController().signal);

    test("fails at a variable without a value, which it names with the ways out", async () => {
      const forms = [
        [`${guard}; echo done; exit $LASTEXITCODE`, "LASTEXITCODE"],
        [`${guard}; $c = $LASTEXITCODE; echo done; exit $c`, "c"],
        [`$out = ${guard}; echo $out; exit $LASTEXITCODE`, "out"],
        [`$r = ${json}; $r`, "r"],
        ["exit $1", "1"],
      ];
      for (const [command, name] of forms)
        await assert.rejects(run(command), (err) => {
          assert.ok(err.message.startsWith(`bash has no value for $${name}: write \${${name}:-} `), `${command}: ${err.message}`);
          assert.match(err.message, /"shell": "bash".*"shell": "powershell"/);
          return true;
        });
      await assert.rejects(run(". /dev/stdin <<< 'echo $pure_nope'"), /pure_nope/, "in a file that it sources");
    });

    test("fails too when only a part of a pipe or an inner shell ended there", async () => {
      const parts = [`$data | ${guard}`, "x=$(echo $data); exit 0", 'echo "$(echo $data)"', "( echo $data ); exit 0", "printf x >&2; $data | cat"];
      for (const command of parts) await assert.rejects(run(command), /bash has no value for \$data/, command);
      await assert.rejects(run(`$input | ${guard}`), /bash has no \$input/);
    });

    test("a refusal stays one", async () => {
      assert.match((await run(`x=$(echo $data); ${guard}`)).block, /no$/);
      assert.deepEqual(await run(`x=$(echo $data); ${json}`), { block: "no" });
    });

    test("fails at a command that there is none of, also in front of a pipe", async () => {
      const passes = script("0");
      const forms = [
        [`gc rules.json | ${passes}`, "gc"],
        [`"some text" | ${passes}`, "some text"],
        [`'{"path": "a/b"}' | ${passes}`, '{"path": "a/b"}'],
        ["x=$(pure_nope); exit 0", "pure_nope"],
        ["pure_nope", "pure_nope"],
      ];
      for (const [command, name] of forms)
        await assert.rejects(run(command), (err) => {
          assert.ok(err.message.startsWith(`bash has no command "${name}": write || true `), `${command}: ${err.message}`);
          assert.match(err.message, /"shell": "bash".*"shell": "powershell"/);
          return true;
        });
      const fine = ["pure_nope || true", "if pure_nope || false; then exit 3; fi", "cat < pure_nope; exit 0", "bash -c pure_nope; exit 0"];
      for (const command of fine) assert.equal(await run(command), undefined, command);
      assert.equal(await run("pure_nope; exit 0", { shell: "bash" }), undefined);
    });

    test("what a hook decided before that holds", async () => {
      const says = (o) => script(`console.log(JSON.stringify(${JSON.stringify(o)}))`);
      const specific = (o) => says({ hookSpecificOutput: o });
      const refusals = [
        [json, { block: "no" }],
        [says({ continue: false, stopReason: "halt" }), { stop: "halt" }],
      ];
      const others = [
        [specific({ permissionDecision: "ask", permissionDecisionReason: "sure?" }), { ask: "sure?" }],
        [specific({ updatedInput: { command: "ls" } }), { input: { command: "ls" } }],
      ];
      // Where bash ended with a failure, a check behind it may not have run: only a refusal holds.
      const failed = ["exit $LASTEXITCODE", "x=$(echo $data)", "pure_nope"];
      const ended = ["x=$(pure_nope); exit 0", "echo 'pure-hook: line 1: x: unbound variable' >&2"];
      const ok = [
        ...ended.flatMap((end) => [...refusals, ...others].map((a) => [end, a])),
        ...failed.flatMap((end) => refusals.map((a) => [end, a])),
      ];
      for (const [end, [command, answer]] of ok) assert.deepEqual(await run(`${command}; ${end}`), answer, `${command}; ${end}`);
      for (const end of failed)
        for (const [command] of others) await assert.rejects(run(`${command}; ${end}`), /^Error: bash has no /, `${command}; ${end}`);
      const both = says({ continue: false, stopReason: "halt", hookSpecificOutput: { updatedInput: { command: "ls" } } });
      assert.deepEqual(await run(`${both}; pure_nope`), { stop: "halt" });
      for (const nothing of ["{", "text", '{"hookSpecificOutput": {"additionalContext": "x"}}'])
        await assert.rejects(run(`echo '${nothing}'; exit $LASTEXITCODE`), /no value for \$LASTEXITCODE/, nothing);
    });

    test("fails when its stderr was cut and may have said what bash did not have", async () => {
      const much = script('process.stderr.write("x".repeat(1100000))');
      await assert.rejects(run(`${much}; gc x | ${script("0")}`), /wrote more to stderr than pure keeps/);
      assert.deepEqual(await run(`${much}; ${json}`), { block: "no" });
      assert.equal(await run(much, { shell: "bash" }), undefined);
    });

    test("with onFailure: block it refuses", async () => {
      const hook = { event: "PreToolUse", onFailure: "block", run: commandHook({ command: `$data | ${guard}` }) };
      assert.match((await dispatch([hook], input, new AbortController().signal, { id: "t" })).block, /no value for \$data/);
    });

    test("goes on with what it sets, a default, a shell of its own, or a shell that it names", async () => {
      const commands = [
        "x=1; exit $((x - 1))",
        'for f in a b; do echo "$f"; done',
        'read -r line; echo "$line"',
        '[ -z "${pure_nope:-}" ]',
        "echo a | awk '{print $1}'",
        'echo "$@$#$?"',
        'echo "$PATH" "$HOME"',
        "bash -c 'exit $pure_nope'",
        "bash -uc 'echo $pure_nope'; exit 0",
      ];
      for (const command of commands) assert.equal(await run(command), undefined, command);
      assert.equal(await run("exit $pure_nope", { shell: "bash" }), undefined);
      assert.equal(await run('echo "$pure_nope$given"; [ "$given" = 1 ]', { shell: "sh", env: { given: "1" } }), undefined);
      assert.equal(await run('[ "$given" = 1 ]', { env: { given: "1" } }), undefined);
    });
  });

  test("elsewhere a variable without a value is empty, as before", { skip: process.platform === "win32" }, async () => {
    const run = commandHook({ command: 'x=$(echo $pure_nope); [ -z "$pure_nope$1" ]' });
    const input = { event: "PreToolUse", agent: "agent", cwd: process.cwd(), call };
    assert.equal(await run(input, new AbortController().signal), undefined);
  });

  test("on Windows a command for another shell fails, and refuses nothing", { skip: defaultHookShell() !== "bash" }, async () => {
    const run = (command, shell) =>
      commandHook({ command, ...(shell ? { shell } : {}) })(
        { event: "PreToolUse", agent: "agent", cwd: process.cwd(), call },
        new AbortController().signal,
      );
    await assert.rejects(run("node hooks\\guard.js; exit 2"), /^Error: bash drops the backslashes/);
    await assert.rejects(
      run("if ($true) { exit 2 }"),
      /bash can't read this command; one written for PowerShell needs "shell": "powershell": .*line 1/,
    );
    await assert.rejects(run("echo first >&2\nif )"), /bash can't read this command/, "after a line that ran");
    const refusal = await run("bash -c 'if )'; exit 2");
    assert.match(refusal.block, /-c: line 1: syntax error/, "of a bash that the hook ran: a refusal");
    assert.match((await run("eval 'if )'; exit 2")).block, /eval: line 1: syntax error/, "of an eval of the hook's own: a refusal");
    await assert.rejects(run("cmd /c exit 2"), /write cmd \/\/c/);
    assert.ok((await run("cmd //c exit 2")).block);
    assert.deepEqual(await run("if ($true) { exit 2 }", "powershell"), { block: "Blocked by a hook (exit code 2)." });
    assert.deepEqual(await run("echo a\\b >&2; exit 2", "bash"), { block: "ab" }, "bash was asked for");
    await assert.rejects(run("exit${IFS}3"), /exited with code 3/, "as it is written, also without a space");
  });
});

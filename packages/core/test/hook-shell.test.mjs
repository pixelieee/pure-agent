import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { commandHook, defaultHookShell, findShell } from "@pure-agent/core";
import { maybeUnreadable, notForBash, unsetVariable } from "../dist/hook-shell.js";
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

  test("a command that bash reads as another one is told from one that it reads as it stands", () => {
    const paths = ["node C:\\hooks\\guard.js", "node hooks\\guard.js", "node C:\\.x\\-y", '"a" b\\1', "\\\\server\\share\\x"];
    for (const command of paths) assert.match(notForBash(command) ?? "", /quotes.*\/.*"shell": "powershell"/, command);
    for (const command of ["node $env:DIR/guard.js", 'node "$Env:DIR/guard.js"', `echo \${env:X}`])
      assert.match(notForBash(command) ?? "", /write \$NAME, or add "shell": "powershell" \(with "; exit \$LASTEXITCODE"/, command);
    for (const command of ["$input | node guard.js", '"$Input" | x', `\${input} | node input.js`, "x=input; $input | node guard.js"])
      assert.match(notForBash(command) ?? "", /has no \$input.*"shell": "powershell"/, command);
    const cmds = [
      "cmd /c exit 2",
      "CMD.exe /d /s /c x",
      "cmd //d /c x",
      "a && cmd '/c' x",
      '"C:\\Windows\\System32\\cmd.exe" /c x',
      "(cmd /cexit)",
      "cmd /c hooks\\guard.bat",
    ];
    for (const command of cmds) assert.match(notForBash(command) ?? "", /write cmd \/\/c, or add "shell": "cmd"/, command);
    const inputs = [
      'input=$(cat); echo "$input"',
      "read -r input; echo $input",
      "while read a input; do echo $input; done",
      "echo $inputs",
      "echo '$input'",
    ];
    for (const command of [
      ...inputs,
      "cmd //c dir",
      "cmd //d //c x",
      'echo "cmd /c"',
      "MSYS_NO_PATHCONV=1 cmd /c x",
      "my-cmd /c x",
      "x.cmd /c",
      "ls /c",
      "cmd",
    ])
      assert.equal(notForBash(command), undefined, command);
    const asIs = ['node "C:\\hooks\\guard.js"', "node 'C:\\a'", "find . -name \\*.js -exec cat {} \\;", "a\\ b", "node C:/x.js", "pwsh -c '$env:X'"];
    for (const command of [...asIs, "echo \\$env:X", "a \\\n  b", 'echo "\\"" $ENV', "x\\"]) assert.equal(notForBash(command), undefined, command);
  });

  test("a very long command is read in one pass", () => {
    for (const part of ["cmd //", "for ", "input= $input ", "MSYS_NO_PATHCONV cmd ", "read x "])
      assert.equal(notForBash(part.repeat(50_000)), undefined, part);
    assert.match(notForBash(`${"for ".repeat(50_000)}; $input`), /has no \$input/);
  });

  test("a command inside of one is read too", () => {
    const guard = "node C:\\Users\\me\\guard.js";
    const paths = [`x="$(${guard})"`, `x=$(${guard})`, `echo "\`${guard}\`"`, `echo "$(echo "$(${guard})")"`, `"$(a "b")" ${guard}`];
    for (const command of paths) assert.match(notForBash(command) ?? "", /backslashes/, command);
    assert.match(notForBash('x="$(cmd /c x)"') ?? "", /cmd \/\/c/);
    const fine = [
      `x="$(node 'C:\\a')" "b\\c"`,
      'x="$(echo "a\\b") c\\d"',
      '"(" "a\\b"',
      "case x in a) echo;; esac; 'a\\b'",
      "echo $((1 + 2)) 'a\\b'",
      'echo "`x $(a)` b\\c"',
    ];
    for (const command of fine) assert.equal(notForBash(command), undefined, command);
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

  test("the variable without a value is read from bash's own line, in the language that it speaks", () => {
    const languages = [
      (name, line) => `pure-hook: line ${line}: ${name}: unbound variable\n`,
      (name, line) => `pure-hook: Zeile ${line}: ${name} ist nicht gesetzt.\n`,
      (name, line) => `pure-hook: 第 ${line} 行： ${name}: 未绑定的变量\n`,
    ];
    for (const says of languages) {
      const sample = `+ eval 'echo $pure_sample_of_none'\n${says("pure_sample_of_none", 1)}`;
      for (const name of ["LASTEXITCODE", "x", "1", "a[0]"]) assert.equal(unsetVariable(`before ${says(name, 12)}after\n`, sample), name);
      assert.equal(unsetVariable(says("$1", 1), sample), "1");
      const others = ["./guard.sh", "bash"].map((shell) => says("x", 1).replace("pure-hook", shell));
      for (const other of ["pure-hook: line 1: x: command not found\n", ...others]) assert.equal(unsetVariable(other, sample), undefined, other);
    }
    assert.equal(unsetVariable(languages[0]("x", 1), ""), undefined);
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

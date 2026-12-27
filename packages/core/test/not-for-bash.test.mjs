import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { hasOrElse, notForBash } from "../dist/not-for-bash.js";

describe("notForBash", () => {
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

  test("a command of PowerShell is told where a command starts", () => {
    const starts = [
      "",
      "x; ",
      "x | ",
      "x && ",
      "x\n",
      "( ",
      "x=$(",
      'x="$(',
      "`",
      "if ",
      "! ",
      "{ ",
      "case x in a) ",
      "case x in (a) ",
      "case x in (a) y;; b) ",
      "f() { ",
    ];
    for (const before of [...starts, "echo 'x' | ", "x 2>&1 | ", "[[ a || b ]] && ", "x # it's\n", "x | \\\n"])
      for (const command of ["Get-Content x.json | y", "get-content x", "Select-String x", "ConvertFrom-Json", "Set-Item x", "Write-Host"])
        assert.match(
          notForBash(before + command) ?? "",
          /^\S+ is a command of PowerShell: add "shell": "powershell".*"shell": "bash"/,
          before + command,
        );
    const fine = [
      "git-lfs x",
      "./Get-Rules x",
      "Get-Rules.sh x",
      "docker-compose up",
      "add-apt-repository x",
      "echo Get-Content",
      "echo 'x; Get-Content'",
    ];
    const words = ["[[ $c =~ (Get-Content|Set-Item) ]]", "x=(Get-Content x)", "echo ${x:-; Get-Content}", "x # | Get-Content", "x \\| Get-Content"];
    const patterns = ["case $c in Get-Item*|Get-Content) x;; Set-Item) y;; esac", "case $c in (Get-Item|Set-Item) x;; esac"];
    for (const command of [...fine, ...words, ...patterns]) assert.equal(notForBash(command), undefined, command);
  });

  test("a parameter of PowerShell is told on a name that bash has too", () => {
    const forms = [
      "cat -Raw rules.json | x",
      "cat rules.json -Encoding utf8 | x",
      "x | cat 'a b' -Raw",
      "ls -Recurse -Filter *.env | x",
      "x | sort -Unique",
      "x | where { $_ }",
      "x | where Name -like *.env",
    ];
    for (const command of forms) assert.match(notForBash(command) ?? "", /^"\w+.*" is written for PowerShell: add "shell": "powershell"/, command);
    const fine = [
      "ls -Rla",
      "ls -Alh | sort -Vru",
      "diff -raw a b",
      "cat 'a -Filter b'",
      "cat a | x -Raw",
      "cat a; x -Filter b",
      "cat a-Raw",
      "x $(cat a) -File b",
      "x `cat a` -File b",
      "sort -Uniquely",
      "echo -Name",
      "where git",
      "find . -Name x",
    ];
    for (const command of fine) assert.equal(notForBash(command), undefined, command);
  });

  test("type in front of a pipe is told when it names a file", () => {
    for (const command of ["type rules.json | x", "type 'a b/c' | x", 'x; type "$dir/rules" y | x', "TYPE a.txt|x"])
      assert.match(notForBash(command) ?? "", /write cat FILE, or add "shell": "powershell"/, command);
    for (const command of ["type node", "type node | x", "type -p a.sh | x", "type a.sh || x", "type a.sh; x | y", "echo type a.txt | x"])
      assert.equal(notForBash(command), undefined, command);
  });

  test("the place is kept behind comments, patterns and quoted characters", () => {
    const path = "node C:\\Users\\me\\guard.js";
    const before = [
      "x # it's\n",
      'x # it"s\n',
      "# `\n",
      "x=`y # it's`; ",
      'x="$(case y in a) z;; b) z;; esac)"; ',
      'x="$(case y in (a) z;; esac)"; ',
      'x="$(case $(y) in a) echo "it\'s";; esac)"; ',
      'x="$(case `y` in a) echo "it\'s";; esac)"; ',
      'x="$(case y in a) z; esac)"; ',
      'x="$(f() { case y in a) z;; esac; })"; ',
      "x a\\ #'b'; ",
      "x $(a)#b; ",
      "x `a`#b; ",
      "x ${a:- #b}; ",
      "x ${a#(}; ",
      "x $'it\\'s'; ",
      "x $#; ",
    ];
    for (const b of before) {
      assert.match(notForBash(b + path) ?? "", /backslashes/, b);
      assert.equal(notForBash(`${b}node 'C:\\a'`), undefined, b);
      assert.match(notForBash(`${b}Get-Content x`) ?? "", /^Get-Content/, b);
    }
    for (const command of [
      `x="$(case y in a) ${path};; esac)"`,
      `x="$(case y in a) z;; b) ${path};; esac)"`,
      `x="$(case y in (a) ${path};; esac)"`,
      `x="$(case $(y) in a) ${path};; esac)"`,
    ])
      assert.match(notForBash(command) ?? "", /backslashes/, command);
    for (const command of ["x # node C:\\a\\b", "x # $input", "# cmd /c x"]) assert.equal(notForBash(command), undefined, command);
  });

  test("|| counts outside quotes", () => {
    for (const command of ["x || y", "x||y", 'x="$(y || z)"', "[[ a ]] || x"]) assert.ok(hasOrElse(command), command);
    for (const command of ["x | y", "x '||' y", "node -e 'a || b'", "[[ a || b ]]", "x # || y", "x \\|| y"]) assert.ok(!hasOrElse(command), command);
  });

  test("the time to read a command grows only as its length does", () => {
    const parts = [
      "type a.b ",
      "type 'a.b' ",
      ";type a",
      "type a\n",
      "cat 'a' ",
      ";cat -Ra",
      ";type '....",
      ";Get-",
      ";case x in ",
      "${",
      "$(",
      "`",
      "# ",
      "x=`# `;",
      "\\ ",
      "a|",
      "[[ ",
      "$'",
    ];
    const time = (part, times) => {
      const command = part.repeat(times);
      const from = performance.now();
      notForBash(command);
      return performance.now() - from;
    };
    // Sixteen times the length takes some sixteen times as long, and 256 times when the time grows with the square.
    for (const part of parts) assert.ok(time(part, 160_000) < 100 * Math.max(time(part, 10_000), 20), part);
  });
});

// The "always" rules for shell commands (command-rules.ts): what is remembered, and what it allows.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { commandRules, onlyReads, rulesAllow, rulesText } from "../dist/command-rules.js";

const text = (command, bash = true) => rulesText(commandRules(command, bash));
const kinds = (command, bash = true) => commandRules(command, bash).map((r) => r.kind);
/** Whether `next` runs unasked after an "always" for each of `before`. */
const allows = (before, next, bash = true) =>
  rulesAllow(
    [before].flat().flatMap((c) => commandRules(c, bash)),
    next,
    bash,
  );

/** One command for every rule of the list. */
const everyRule = [
  "cat a; head a; tail a; ls a; grep a b; echo a; pwd; true; false; wc a; sort a; uniq; cut -c 1 a; tr a b; diff a b",
  "find a; rg a; sed -n 1p a",
  "git diff; git log; git show; git status; git blame a; git grep a; git ls-files; git ls-tree a",
  "git rev-parse a; git shortlog; git describe",
  "npm test; npm run build; pnpm test; pnpm run build; yarn test; yarn run build",
  "node --test; tsc --noEmit; eslint a; biome check; biome ci; biome format; biome lint; pytest",
  "cargo build; cargo check; cargo clippy; cargo test; go test; go vet",
];

describe("onlyReads()", () => {
  test("known readers, alone or chained, on files of the working directory", () => {
    for (const command of [
      "ls",
      "ls -la src/core",
      "cat README.md package.json",
      "find . -path ./node_modules -prune -o -name '*.ts' -print | head -50",
      "grep -rn 'a|b' src | sort -r | uniq -c",
      "rg -n --glob '*.ts' 'x > y' packages && sed -n '1,40p' a.ts",
      "cat src/*.ts | wc -l",
      "pwd; echo '---'; ls",
    ])
      assert.equal(onlyReads(command, true), true, command);
    assert.equal(onlyReads("ls -la src", false), true, "one of plain words in any shell");
  });

  test("not: any other program or option, a redirection, a place outside, or what cannot be read with certainty", () => {
    for (const command of [
      "",
      "node --version",
      "npm test",
      "git status",
      "git diff",
      "rm a",
      "ls && rm a",
      "ls | xargs rm",
      "ls | tee a",
      "cat a | sh",
      "ls > a",
      "ls >> a",
      "ls 2>/dev/null",
      "ls 2>&1",
      "ls; ls >/dev/null",
      "sort -o a b",
      "uniq a b",
      "find . -delete",
      "find . -exec rm {} +",
      "find . -fprint a",
      "rg --pre ./x a",
      "sed -n '1w a' b",
      "sed -i s/a/b/ c",
      "cat /etc/passwd",
      "cat ~/.ssh/config",
      "cat ../a",
      "ls ..",
      "ls .*",
      "cat src/.*/a",
      "cat C:/a",
      "grep -f/etc/passwd a",
      "grep -rf/etc/passwd a",
      "grep --file=../a b",
      "cat //host/share/a",
      "cat $HOME/a",
      "cat $(ls)",
      "cat `ls`",
      "cat <(ls)",
      "cat < a",
      "ls & rm a",
      "(ls)",
      "PAGER=x ls",
      "./ls",
      "ls # a",
      "cd src && ls",
    ])
      assert.equal(onlyReads(command, true), false, command);
    assert.equal(onlyReads("ls; ls", false), false, "a chain outside bash");
  });
});

describe("command rules", () => {
  test("a chain gets a rule for each of its commands, each once", () => {
    const table = {
      'git diff && echo "--- README ---" && cat README.md && echo "--- NODE ---" && node --version': "git diff …, echo …, cat …, node --version",
      "find . -path ./node_modules -prune -o -type f -print | head -50": "find …, head …",
      "git status --short 2>/dev/null; npm test 2>&1 | tail -20": "git status …, npm test …, tail …",
      "ls -la src | wc -l; grep -rn 'a|b' src | sort -r": "ls …, wc …, grep …, sort …",
      "git log --oneline -5\nsed -n '1,40p' a.ts": "git log …, sed -n …",
      "npm run build --silent || true": "npm run build …, true …",
      "node --test a.test.mjs && cargo test -p core": "node --test …, cargo test …",
      "git diff --stat": "git diff …",
      "git add a && git diff": "git add a, git diff …",
      "git; git diff": "git, git diff …",
      "ls ../x": "ls …",
    };
    for (const [command, rules] of Object.entries(table)) assert.equal(text(command), rules);
    for (const commands of everyRule) assert.deepEqual([...new Set(kinds(commands))], ["prefix"], commands);
  });

  test("another chain runs unasked when each of its commands is covered, in any order", () => {
    const first = 'git diff && echo "--- a ---" && cat README.md && node --version';
    assert.ok(allows(first, "cat package.json | cat; echo done && git diff --stat 2>/dev/null"));
    assert.ok(allows(first, "node --version"));
    assert.ok(allows(first, "echo 'a && rm -rf ~; $(x)'"));
    assert.ok(!allows(first, "git diff && git push"));
    assert.ok(!allows(first, "git diff && node x.js"));
    assert.ok(allows(["git diff", "npm test"], "git diff && npm test"), "rules of two approvals add up");
  });

  test("a known command keeps its rule with the options of the list", () => {
    for (const command of [
      "git diff --text HEAD~2 -- src/a.ts",
      "git log --oneline -20 --author=a -Sfoo --format='%h %an'",
      "git show --stat HEAD^",
      "git grep -nE 'a.b' src",
      "sort -t, -k2,2nr a",
      "find . -name '*.ts' -mtime -7 -size +10k",
      "rg -n -g '!dist' -A3 'a|b(c)' src",
      "cut -d: -f1 a",
      "npm test --silent -- a.test.mjs",
      "npm test src/a.spec.tsx",
      "npm test -w packages/tui",
      "npm run build --workspace=@a/b",
      "npm run build -w packages/tui --if-present",
      "node --test --test-name-pattern='a b' test/*.mjs",
      "node --test --test-name-pattern 'a*' a.test.js",
      "uniq -f 1 -c",
      "node --test --test-name-pattern a packages/*/test/*.test.mjs ./test-a.js test.cjs a_test.ts",
      "tsc --noEmit --pretty",
      "eslint src --ext .ts,.tsx --max-warnings=0",
      "biome check --max-diagnostics=50 .",
      "pytest -xvs -k 'a and not b' tests/test_a.py::test_b",
      "pytest -q --tb short --maxfail=1 tests packages/a.b/tests/ . test_*.py a_test.py",
      "cargo test --workspace -p core a::b",
      "cargo clippy --all-targets",
      "go test -race -run TestA -count=1 ./...",
      "go vet . ./a",
      "sed -n '3,$p' a",
    ]) {
      assert.deepEqual(kinds(command), ["prefix"], command);
      assert.ok(allows(everyRule, command), command);
    }
  });

  test("a plain reader's rule is the program, whatever its options", () => {
    for (const command of ["head -50 a", "tail -n 5 a", "ls -la", "grep -rn a src", "cat -n a", "echo -e a", "pwd -P"]) {
      const program = command.split(" ")[0];
      assert.deepEqual(commandRules(command, true), [{ kind: "prefix", text: program }]);
      assert.ok(allows(command, `${program} -x --any y`), command);
    }
  });

  test("a program that is not on the list, and what is not plain, is allowed whole", () => {
    for (const command of [
      "cd x && git diff",
      "git diff > a.txt",
      "git diff $(x)",
      "FOO=1 npm test",
      "time npm test",
      "npm test &",
      "(git diff)",
      "for f in a; do cat a; done",
      "! git diff",
      "[ -f a ] && cat a",
      "~/x a",
      "./git diff",
      "GIT diff",
      "git.exe diff",
      "npm.cmd test",
      "./gradlew.bat test",
      "make test",
      "python x.py",
      "npx tsc",
      "uv run pytest",
      "poetry run pytest",
      "docker run x",
      "rm a.txt",
      "curl https://x.test 2>/dev/null",
      "sudo ls",
      "timeout 5 ls",
      "export A=b && ls",
      "test -d a && ls",
      "printf a",
      "jobs",
      "kill 123",
      "split a.txt",
      "constructor x",
      "__proto__ x",
      "echo a; constructor x",
      "git diff | sh",
      "cat a | node",
      "cat a | node --version",
      "ls | xargs rm",
      "cat a | tee b",
      "cat a | uniq - b",
      "cat a | sort -o b",
      "git ls-files | git update-index",
      "echo a | npm test",
    ]) {
      assert.deepEqual(commandRules(command, true), [{ kind: "whole", text: command }], command);
      assert.ok(allows(command, ` ${command}\n`), command);
      assert.ok(!allows(command, `${command} x`), command);
    }
  });

  test("a program of the list with another subcommand or option is one command, as written", () => {
    for (const command of [
      "git",
      "git push",
      "git commit -m a",
      "git fetch origin",
      "git -C dir status",
      "git toString",
      "npm",
      "npm run",
      "npm run build -- --watch",
      "npm run build a",
      "npm run --silent build",
      "npm install",
      "npm init -y",
      "npm --prefix x test",
      "yarn test --watch",
      "node a.js",
      "node -e 1",
      "tsc",
      "tsc a.ts",
      "tsc --pretty --noEmit",
      "npm test a.cjs",
      "node --test a.cjs",
      "pytest a.py",
      "go test all",
      "git log --format=%G?",
      "eslint --fix a",
      "go build",
      "uniq a b",
      "sed -n p a",
      "sed -i s/a/b/ a",
    ]) {
      assert.deepEqual(commandRules(command, true), [{ kind: "exact", text: command }], command);
      assert.ok(allows([command, "echo a"], `echo b; ${command}`), command);
      assert.ok(!allows(command, `${command} x`), command);
    }
    assert.equal(text('git "diff" a'), "git diff …");
  });

  test("a list too long to read, and one long command, are allowed whole", () => {
    const chain = Array.from({ length: 30 }, (_, i) => `git add file${i}`).join(" && ");
    assert.deepEqual(kinds(chain), ["whole"]);
    assert.deepEqual(kinds(`git add ${"a".repeat(300)}`), ["whole"]);
  });

  test("only as written", () => {
    const rules = [...everyRule, "git add a", "rm a.txt", "curl https://x.test/a"].flatMap((c) => commandRules(c, true));
    const parsing = [
      ["git diff; rm -rf ~", "git diff && rm x", "git diff || rm x", "git diff | rm x", "git diff\nrm x", "git diff&&rm x"],
      ["git diff & rm x", "git diff &", "git diff &>/dev/null & rm x"],
      ["echo 'a' ; rm x '", `echo "a\\\\"; rm x "`, `echo 'a\\'; rm x; echo '`, `echo "a"'b';rm x`],
      [`echo "a\\"; rm x`, "echo 'a\nrm x"],
      ['echo "$(rm x)"', 'echo "`rm x`"', 'git diff "$(rm x)"', 'git diff "$x"', "echo $'a\\'; rm x'"],
      ["echo \\\nrm x", "git diff \\; rm x", "find . -d\\elete", "echo a\\\\; rm x"],
      ["echo a\rrm x", "git diff\r\nrm x", "git\u00a0diff", "echo a\u2028rm x", "git diff a\u00e0--output=x"],
      ["git diff # a\nrm x", "echo a #'\nrm x\n#'"],
      ["echo x > .git/a", "echo x >> ~/.a", "cat a>b", "echo x >/dev/null/../../b", "echo x >|b", "cat a | tee b"],
      ["echo 'rm x' | sh", "cat a | python3 -", "echo a | xargs rm", "cat a |\nsh", "cat <<E | sh\nrm x\nE", "cat a | sort -o x"],
      ["(git diff; rm x)", "{ git diff; rm x; }", "git diff <(rm x)", "cat >(rm x)"],
      ["PATH=. git diff", "alias git=rm; git diff", "git() { rm x; }; git diff", "export PATH=.; git diff", "cd /x && git diff"],
      ["hash -p ./x git; git diff", "printf -v PATH .; git diff", "printf 'a%n' PATH", "read PATH; git diff", "test -v 'a[$(x)]'"],
      ["git d*", "g* diff", "[g]it diff", "git 'diff x'", "git  -c core.pager=x diff", "/tmp/git diff", "git-diff a", "git diffx"],
    ];
    const commandsAndOptions = [
      ["git diff --output=x", "git diff --outp=x", "git log --output x", "git diff --ext-diff", "git diff --textconv", "git diff '--output=x'"],
      ["git grep -Osh x", "git grep -nOsh x", "git grep -3O x", "git grep --open-files-in-pager=sh x", "git push", "git add b", "git add a b"],
      [
        "find . -delete",
        "find . -exec rm a",
        "find . -execdir rm a",
        "find . -fprintf x a",
        "find . -ok rm a",
        'find . "-delete"',
        "find . -del'ete'",
      ],
      ["rg --pre ./x a", "rg --pre=./x a", "rg -z a", "sort -o x", "sort -uo x a", "sort --compress-program=./x a", "wc --libxo=encoder=x a"],
      ["uniq a b", "diff -l a b", "sed -n 1e a", "sed -n 1p a -i", "sed -n '1w x' a", "sed -n -f x a", "sed 1p a"],
      ["npm test --node-options=--import=x", "npm test --script-shell=./x", "npm test -script-shell=./x", "npm test --prefix ../x", "npm test --x"],
      [
        "npm run other",
        "npm run build -- --config=x",
        "npm run build a",
        "npm exec x",
        "npm install x",
        "npm init x",
        "npm pkg set a=b",
        "npm testx",
      ],
      ["pnpm test --silent", "yarn run build --x", "yarn create x", "pnpm dlx x"],
      [
        "node --test --import=./x",
        "node --test --require ./x",
        "node --test --test-reporter=./x",
        "node --test -e 1",
        "node --import ./x --test",
        "node a.js",
      ],
      ["tsc -p x", "tsc --outDir x", "tsc -outDir x", "tsc @x", "eslint --config x a", "eslint -f ./x a", "eslint --rulesdir x a", "eslint --fix a"],
      ["tsc", "tsc --pretty", "tsc --version", "tsc --noEmit a.ts", "tsc --noEmit --noEmit false", "tsc --noEmit --noEmit=false"],
      [
        "npm test --silent=--x=./a.cjs",
        "npm test --if-present=--x=./a.cjs",
        "npm test -s=--x=./a.cjs",
        "npm test --silent=a",
        "npm run build --silent=--x=./a.cjs",
        "npm test --workspace=--x=./a.cjs",
        "npm test -w=--x=./a.cjs",
        "npm test -w --x=./a.cjs",
        "npm run build -w a b",
        "node --test --test-only=--x",
        "node --test --test-name-pattern=--x",
        "cargo test --all=--x",
        "cargo test --features=--x",
        "go test -v=--x",
        "eslint --quiet=--fix a",
        "pytest --quiet=-px",
      ],
      [
        "node --test a.cjs",
        "node --test -- a.cjs",
        "node --test test",
        "node --test a.test.js b.cjs",
        "node --test --test-only a.cjs",
        "node --test --test-name-pattern a b.cjs",
        "node --test node_modules/a/a.test.js",
        "node --test *",
        "node --test a/*",
        "node --test atest.js",
        "node --test a.test.json",
        "npm test a.cjs",
        "npm test -- a.cjs",
        "npm test --silent a.cjs",
        "yarn test a.js",
        "pnpm test a",
        "pytest a.py",
        "pytest a.py::b",
        "pytest *",
        "pytest a/*",
        "pytest -q a.py",
        "pytest -k a b.py",
        "pytest --lf b.py",
        "go test all",
        "go test std",
        "go test a.test/b",
        "go vet a.test/b/...",
        "go test -race a.test/b",
      ],
      ["cargo test -p../a", "cargo test -p/a", "cargo test -pC:/a", "pytest -k../a"],
      // A pattern in the place of a value: bash makes several words of it, and only the first is the value.
      ["node --test --test-name-pattern d*", "node --test --test-timeout d*", "uniq -f 1*", "uniq -cf 1*", "pytest -k d*", "go test -run a*"],
      ["npm test -w d*", "npm run build -w d*"],
      ["node --test Node_Modules/a/test.mjs", "npm test NODE_MODULES/a/a.test.js", "node --test NODE_M~1/a/test.mjs"],
      ["git log --format=%+G?", "git log --pretty=%-GK", "git log --format='% G?'"],
      ["git log --format=%G?", "git show --pretty='%h %GK'", "git log --format='%C(red)%h'", "git diff --stat=1 --cached=a"],
      ["biome check --write", "biome check --config-path=x", "pytest -p x", "pytest -c x", "pytest -vp x", "pytest --basetemp=x", "pytest @x"],
      ["cargo test --config x", "cargo +x test", "cargo test --target-dir x", "cargo clippy --fix", "cargo clippy -- -Clinker=x", "cargo run"],
      ["go test -exec ./x", "go test --toolexec=./x", "go vet -vettool=./x", "go test -c", "go test -o x", "go build -o x", "go env -w A=b"],
      ["find *", "find . *", "git diff *", "rg a [-]*", "git diff ?-output=x", "find . -d*"],
      ["rm b.txt", "rm a.txt b.txt", "curl https://x.test/a -o b", "curl -d @a https://x.test/a"],
    ];
    const values = ["a$x", "a`x`", "a(x", "a)x", "a;x", "a&x", "a|x", "a<x", "a>x", "a\nx", 'a"x', "a\\x"];
    const plain = ["git diff", "npm test", "node --test", "eslint", "pytest", "cargo test", "go test"];
    const project = ["a%x%", "a^x", "a!x", "@x", "../x", "/x", "~/x", "C:/x", "a/../../x"];
    const patterns = [
      "[.][.]/a.test.js",
      "{..,x}/a.test.js",
      "{C:/x,a}/a.test.js",
      ".?/a.test.js",
      "./.*/a.test.js",
      ".[.]/a.test.js",
      "a/.*/test_a.py",
    ];
    const upwards = ["/dev/fd/../../sys/x", "/dev/./fd/3", "/dev//stdin/../x", "../../dev/fd/../x", "/a/../b", "/..", "C:/a/../b", "/a/./../b"];
    const paths = ["//x/a", "//x", "\\\\x\\a", "\\\\?\\UNC\\x\\a", "\\??\\UNC\\x\\a", "/proc/sys/Device/Mup/x/a", "file://x/a"];
    const all = [
      ...parsing.flat(),
      ...commandsAndOptions.flat(),
      ...plain.flatMap((c) => values.map((v) => `${c} '${v}'`)),
      ...plain.slice(1).flatMap((c) => project.map((v) => `${c} '${v}'`)),
      ...plain.slice(1).flatMap((c) => patterns.flatMap((p) => [`${c} ${p}`, `${c} '${p}'`])),
      ...["cat", "ls", "grep a", "rg a"].flatMap((c) => upwards.map((p) => `${c} '${p}'`)),
      ...["grep --file=/a/../b c", "cat /dev/f?/../x"],
      ...["cat", "ls", "grep a", "git diff", "rg a", "find", "echo"].flatMap((c) => paths.map((p) => `${c} '${p}'`)),
      ...["grep -f//x/a b", "grep --file=//x/a b", "rg a --glob=//x/a", "ls /pro?/sys/x", "ls ../../p*/sys/x"],
    ];
    for (const command of all) assert.ok(!rulesAllow(rules, command, true), JSON.stringify(command));
    for (const command of ["git diff b", "cat b | sort -r", "find . -name x | sort", "npm test -- a.test.js", "git add a", "rm a.txt"])
      assert.ok(rulesAllow(rules, command, true), command);
  });

  test("another shell than bash: the same list for a single command of plain words, all else as written", () => {
    assert.deepEqual([text("git diff --stat", false), text("npm test", false), text("ls -la", false)], ["git diff …", "npm test …", "ls …"]);
    assert.ok(allows("git diff", "git diff HEAD", false));
    for (const command of ["git diff; git diff", "git diff | git diff", "git diff $(x)", "git diffx", "git diff\ngit diff", "git diff --output=x"])
      assert.ok(!allows("git diff", command, false), command);
    for (const command of ["cat '//x/a'", "cat \\\\x\\a", "cat A::\\\\x\\a", "cat @x", "cat a,b", "cat --% a", "cat a\u201d", "cat a # b"])
      assert.ok(!allows("cat a", command, false), command);
    for (const command of [
      "git diff; echo a",
      "rm a.txt",
      "python x.py",
      "find . -delete",
      "git -C dir status",
      "node --version",
      "npm.cmd test",
      "uniq -f1.in -w5.out",
      "cut -d:f a",
      "git diff a\\b",
    ]) {
      assert.deepEqual(commandRules(command, false), [{ kind: "whole", text: command }], command);
      assert.ok(allows(command, command, false), command);
    }
  });
});

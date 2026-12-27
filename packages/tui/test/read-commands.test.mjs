// The bash commands that surely only read files (read-commands.ts).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { readCommands } from "../dist/read-commands.js";

describe("readCommands()", () => {
  test("known readers, alone, chained or piped, with their errors thrown away", () => {
    for (const command of [
      "ls",
      "ls -la src/core",
      "ls -la . src 2>/dev/null",
      "ls -1 2>&1 | head -5",
      "cat README.md package.json",
      "cat -n src/*.ts | wc -l",
      "head -n 20 a.ts; tail -n +5 a.ts; tail -20 b.ts",
      "find . -path ./node_modules -prune -o -name '*.ts' -print | head -50",
      "grep -n 'a|b' src/a.ts | sort -r | uniq -c",
      "grep -nE -C 3 'x{2}' packages/*.ts",
      "rg -n 'x{2}' packages",
      "grep -e a -e r a.txt",
      "rg -n --glob '*.ts' 'x > y' packages && sed -n '1,40p' a.ts",
      "pwd; echo '---'; echo \"src: b\"; ls",
      "cut -d: -f1 a | tr a-z A-Z",
    ])
      assert.ok(readCommands(command), command);
    const words = readCommands("ls -a src | grep 'x y' *.ts")?.map((c) => c.map((w) => [w.text, w.glob]));
    assert.equal(words, undefined, "a pattern at the start of a word may become an option");
    assert.deepEqual(
      readCommands("ls -a src | grep 'x y' ./*.ts").map((c) => c.map((w) => w.text)),
      [
        ["ls", "-a", "src"],
        ["grep", "x y", "./*.ts"],
      ],
    );
  });

  const refused = {
    "another program": [
      "",
      "node --version",
      "npm test",
      "git status",
      "git diff",
      "rm a",
      "diff -r a b",
      "xargs ls",
      "./ls",
      "cd src && ls",
      "PAGER=x ls",
    ],
    "one of a chain": ["ls && rm a", "ls | xargs rm", "ls | tee a", "cat a | sh", "ls & rm a"],
    "a redirection": ["ls > a", "ls >> a", "cat < a", "cat <(ls)", "ls 2>a"],
    "an option that writes or runs something": [
      "sort -o a b",
      "uniq a b",
      "find . -delete",
      "find . -exec rm {} +",
      "find . -fprint a",
      "rg --pre ./x a",
      "sed -n '1w a' b",
      "sed -i s/a/b/ c",
    ],
    "an option that follows links": [
      "grep -r x .",
      "grep -nr x .",
      "grep x . -r",
      "grep --recursive x .",
      "grep -R x .",
      "grep -nRi x .",
      "grep -S x .",
      "grep --dereference-recursive x .",
      "grep --deref x .",
      "find -L .",
      "find -H .",
      "find . -follow",
      "ls -L a",
      "ls -lH a",
      "ls -lF",
      "ls --dereference a",
      "rg -L x",
      "rg --follow x",
    ],
    "an option with a file": [
      "grep -f a b",
      "grep --file=a b",
      "grep --exclude-from=a b",
      "grep -rfC:a b",
      "find . -newer a",
      "wc --files0-from=a",
      "sort --files0-from=a",
    ],
    "a command that does not end": ["tail -f a", "tail -5f a", "tail +5f a", "tail -F a", "tail -nf5 -f a", "tail --follow a", "tail --fol a"],
    "a path outside the working directory": [
      "cat /etc/hosts",
      "cat ~/a",
      "cat ../a",
      "ls ..",
      "ls .*",
      "cat src/.*/a",
      "cat C:/a",
      "cat C:a",
      "cat 'a\\..\\..\\b'",
      "grep -f/etc/hosts a",
      "grep --file=../a b",
      "cat //host/share/a",
    ],
    "what cannot be read with certainty": ["cat $HOME/a", "cat $(ls)", "cat `ls`", "(ls)", "ls # a", "cat *", "cat */a", "cat [ab]", "ls -*", "l* a"],
  };
  for (const [what, commands] of Object.entries(refused))
    test(`not: ${what}`, () => {
      for (const command of commands) assert.equal(readCommands(command), undefined, command);
    });
});

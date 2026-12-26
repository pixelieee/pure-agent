import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { describe, test } from "node:test";
import { Completer, createTheme, Editor, gitignore, glyphs, KeyDecoder, repoFiles, stripAnsi } from "../dist/index.js";

const look = { theme: createTheme("dark", 3), glyphs: glyphs("unicode") };

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "pure-files-"));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return root;
}
const FILES = {
  ".gitignore": "node_modules/\ndist/\n*.log\n/secret.txt\n!keep.log\ndocs/**/draft.md\n",
  "src/editor.ts": "",
  "src/screen.ts": "",
  "src/deep/editor-help.md": "",
  "dist/index.js": "",
  "node_modules/x/index.js": "",
  "app.log": "",
  "keep.log": "",
  "secret.txt": "",
  "sub/secret.txt": "",
  "docs/a/b/draft.md": "",
  "docs/my notes.md": "",
  "README.md": "",
};
const EXPECTED = [
  ".gitignore",
  "README.md",
  "docs/my notes.md",
  "keep.log",
  "src/deep/editor-help.md",
  "src/editor.ts",
  "src/screen.ts",
  "sub/secret.txt",
];

const windows = process.platform === "win32";
const git = (process.env.PATH ?? "")
  .split(delimiter)
  .filter(isAbsolute)
  .map((dir) => join(dir, windows ? "git.exe" : "git"))
  .find(existsSync);

describe("tui files", () => {
  test("gitignore: globs, anchors, directories, negation, **", () => {
    const ig = gitignore(FILES[".gitignore"] + "# comment\nbuild\n");
    assert.ok(ig("dist", true) && !ig("dist", false));
    assert.ok(ig("a/b/app.log", false) && !ig("keep.log", false));
    assert.ok(ig("secret.txt", false) && !ig("sub/secret.txt", false));
    assert.ok(ig("docs/a/b/draft.md", false) && ig("docs/draft.md", false) && !ig("draft.md", false));
    assert.ok(ig("x/build", true) && ig("build", false));
  });

  test("outside git: a walk that honours the root .gitignore", async () => {
    const root = tree(FILES);
    try {
      assert.deepEqual((await repoFiles(root)).sort(), EXPECTED);
      assert.equal((await repoFiles(root, { max: 3 })).length, 3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("inside git: ls-files with untracked files, ignores applied", { skip: !git && "git not installed" }, async () => {
    const root = tree(FILES);
    try {
      execFileSync(git, ["init", "-q"], { cwd: root });
      execFileSync(git, ["add", "src/editor.ts"], { cwd: root });
      assert.deepEqual((await repoFiles(root, { git })).sort(), EXPECTED);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("inside git: a file monitor of the repository is not started", { skip: !git && "git not installed" }, async () => {
    const root = tree(FILES);
    const mark = join(root, ".git", "started").replaceAll("\\", "/");
    try {
      execFileSync(git, ["init", "-q"], { cwd: root });
      execFileSync(git, ["add", "src/editor.ts"], { cwd: root });
      execFileSync(git, ["config", "core.fsmonitor", `touch "${mark}"; :`], { cwd: root });
      assert.deepEqual((await repoFiles(root, { git })).sort(), EXPECTED);
      assert.ok(!existsSync(mark));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("inside git: nothing is fetched for a partial clone", { skip: !git && "git not installed" }, async (t) => {
    const root = tree({ "kept/a.txt": "", "left/b.txt": "" });
    const mark = join(root, ".git", "fetched").replaceAll("\\", "/");
    const run = (...args) =>
      execFileSync(git, ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" }).trim();
    try {
      run("init", "-q");
      run("add", ".");
      run("commit", "-q", "-m", "first");
      try {
        run("sparse-checkout", "set", "--cone", "--sparse-index", "kept");
      } catch {
        return t.skip("this git has no sparse index");
      }
      const left = run("rev-parse", "HEAD:left");
      rmSync(join(root, ".git", "objects", left.slice(0, 2), left.slice(2)), { force: true });
      run("config", "core.repositoryformatversion", "1");
      run("config", "extensions.partialClone", "origin");
      run("config", "remote.origin.url", "ssh://host.invalid/x");
      run("config", "core.sshCommand", `touch "${mark}"; false`);
      assert.ok((await repoFiles(root, { git })).includes("kept/a.txt")); // git 2.56 may add a broken name for the missing tree
      assert.ok(!existsSync(mark));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("without `git` no program is started: the directory is walked", async () => {
    const root = tree(FILES);
    const name = windows ? "git.exe" : "git";
    const { PATH, NoDefaultCurrentDirectoryInExePath: only } = process.env;
    try {
      if (windows) copyFileSync(join(process.env.SystemRoot, "System32", "attrib.exe"), join(root, name));
      else writeFileSync(join(root, name), "#!/bin/sh\nprintf 'other\\0'\n", { mode: 0o755 });
      delete process.env.NoDefaultCurrentDirectoryInExePath; // a shell that sets it would hide the difference
      if (!windows) process.env.PATH = `:${PATH}`;
      assert.deepEqual((await repoFiles(root)).sort(), [...EXPECTED, name].sort());
    } finally {
      if (only !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = only;
      process.env.PATH = PATH;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("tui @ mentions", () => {
  function setup() {
    let updates = 0;
    let release;
    const ready = new Promise((r) => (release = r));
    const editor = new Editor(look);
    const menu = new Completer(editor, { look, commands: () => [], files: () => ready.then(() => EXPECTED), onUpdate: () => updates++ });
    const feed = (bytes) => {
      const d = new KeyDecoder("linux");
      let r;
      for (const e of [...d.feed(bytes), ...d.flush()]) r = menu.handle(e);
      return r;
    };
    return {
      editor,
      menu,
      feed,
      view: () => menu.render(70).map(stripAnsi),
      load: async () => {
        release();
        while (!updates) await new Promise((r) => setImmediate(r));
        return updates;
      },
    };
  }

  test("@ lists the top level once the files arrive, directories first", async () => {
    const { feed, view, load, menu } = setup();
    feed("look at @");
    assert.ok(menu.open);
    assert.deepEqual(view(), ["    listing files…", "  esc close"]);
    assert.equal(await load(), 1);
    assert.deepEqual(view(), [
      "  ❯ docs/",
      "    src/",
      "    sub/",
      "    .gitignore",
      "    README.md",
      "    keep.log",
      "  ↑↓ select · tab insert · esc close",
    ]);
  });

  test("fuzzy over paths, file names first; Tab and Enter insert, a directory keeps the list open", async () => {
    const { feed, view, load, editor, menu } = setup();
    feed("fix @");
    await load();
    feed("edi");
    assert.deepEqual(view().slice(0, 2), ["  ❯ src/editor.ts", "    src/deep/editor-help.md"]);
    assert.equal(feed("\r").kind, "handled", "Enter in the list inserts, it does not send");
    assert.equal(editor.text, "fix @src/editor.ts ");
    assert.ok(!menu.open);
    feed("and @sr\t");
    assert.equal(editor.text, "fix @src/editor.ts and @src/");
    assert.deepEqual(view().slice(0, 3), ["  ❯ src/deep/", "    src/editor.ts", "    src/screen.ts"]);
    feed("\x1b[B\t");
    assert.equal(editor.text, "fix @src/editor.ts and @src/editor.ts ");
    feed("@my\t");
    assert.match(editor.text, /@"docs\/my notes\.md" $/, "a path with a space is quoted");
  });

  test("not offered inside a word, before text, or without a file source", async () => {
    const { feed, menu, editor } = setup();
    feed("mail me@example");
    assert.ok(!menu.open);
    editor.clear();
    feed("@src x\x1b[D\x1b[D\x1b[D\x1b[D");
    assert.ok(!menu.open, "the cursor must end the @ word");
    const plain = new Completer(new Editor(look), { look, commands: () => [] });
    plain.handle({ kind: "paste", text: "@" });
    assert.ok(!plain.open);
  });
});

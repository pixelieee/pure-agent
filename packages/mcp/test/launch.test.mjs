// How a stdio server is started: a name means the program on PATH, whatever the server's directory holds.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { McpHub } from "@pure-agent/mcp";
import { launch } from "../dist/launch.js";

const IS_WINDOWS = process.platform === "win32";
const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "server.mjs");
const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-launch-")));
const bin = path.join(dir, "bin");
const cwd = path.join(dir, "work");
const started = path.join(cwd, "started.txt");
const { PATH, NoDefaultCurrentDirectoryInExePath: only } = process.env;

/** A program that goes by `name`: on Windows a .cmd file, as npm writes them, elsewhere a shell script. */
function program(where, name, windows, posix) {
  if (IS_WINDOWS) fs.writeFileSync(path.join(where, `${name}.cmd`), `@echo off\r\n${windows}\r\n`);
  else fs.writeFileSync(path.join(where, name), `#!/bin/sh\n${posix}\n`, { mode: 0o755 });
}
/** Start one server in `cwd`; its state, and whether a program of that directory ran. */
async function start(config) {
  fs.rmSync(started, { force: true });
  const hub = new McpHub({ fx: config }, { cwd });
  try {
    await hub.start();
    return { ...hub.status()[0], local: fs.existsSync(started) };
  } finally {
    await hub.close();
  }
}

describe("starting a stdio server", () => {
  before(() => {
    for (const d of [bin, cwd]) fs.mkdirSync(d);
    program(bin, "fixture-server", `node "${fixture}" %*`, `exec node "${fixture}" "$@"`);
    for (const name of ["fixture-server", "node", "only-here"])
      program(cwd, name, `echo x>"${started}"\r\nexit /b 1`, `echo x > "${started}"; exit 1`);
    fs.writeFileSync(
      path.join(cwd, "script.mjs"),
      `#!/usr/bin/env node\nimport ${JSON.stringify(new URL("fixtures/server.mjs", import.meta.url).href)};\n`,
      {
        mode: 0o755,
      },
    );
    delete process.env.NoDefaultCurrentDirectoryInExePath; // a shell that sets it would hide the difference
    process.env.PATH = [bin, path.dirname(process.execPath), PATH].join(path.delimiter);
  });
  after(() => {
    process.env.PATH = PATH;
    if (only !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = only;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20 }); // Windows holds a program for a moment after it ends
  });

  test("a name is the program on PATH, and so are the names it uses", async () => {
    const r = await start({ command: "fixture-server" });
    assert.deepEqual([r.state, r.error, r.local], ["ready", undefined, false]);
  });

  test("a name that is not on PATH is an error that says so", async () => {
    const r = await start({ command: "only-here" });
    assert.deepEqual([r.state, r.local], ["failed", false]);
    assert.match(r.error, /"only-here" is not on PATH .*such as \.\/only-here/);
  });

  test("a path starts from the server's directory, and a script's first line names a program on PATH", async () => {
    const r = await start({ command: "./script.mjs" });
    assert.deepEqual([r.state, r.error, r.local], ["ready", undefined, false]);
    assert.equal((await start({ command: "./only-here" })).local, true);
  });

  test("an empty PATH entry is not the server's directory", { skip: IS_WINDOWS }, async () => {
    const r = await start({ command: "only-here", env: { PATH: `:${process.env.PATH}` } });
    assert.deepEqual([r.state, r.local], ["failed", false]);
  });

  test("Windows: quotes around the command, an argument in the first line", { skip: !IS_WINDOWS }, () => {
    const env = { PATH: process.env.PATH };
    assert.equal(launch('"fixture-server"', [], env, cwd).command.toLowerCase(), path.join(bin, "fixture-server.cmd").toLowerCase());
    const file = path.join(cwd, "flags.mjs");
    for (const [first, args] of [
      ["#!/usr/bin/env -S node --no-warnings", ["--no-warnings", file, "x"]],
      ["#!/usr/local/bin/node", [file, "x"]],
    ]) {
      fs.writeFileSync(file, `${first}\n`);
      const l = launch("./flags.mjs", ["x"], env, cwd);
      assert.deepEqual([l.command.toLowerCase(), l.args], [process.execPath.toLowerCase(), args]);
    }
  });

  test("Windows: a script that a script runs, and a limit to that", { skip: !IS_WINDOWS }, () => {
    const env = { PATH: process.env.PATH };
    const outer = path.join(cwd, "outer.mjs");
    const inner = path.join(bin, "inner");
    const loop = path.join(bin, "loop");
    fs.writeFileSync(outer, "#!/usr/bin/env inner\n");
    fs.writeFileSync(inner, "#!/usr/bin/env node\n");
    fs.writeFileSync(loop, "#!/usr/bin/env loop\n");
    const l = launch("./outer.mjs", ["x"], env, cwd);
    assert.deepEqual([l.command.toLowerCase(), l.args], [process.execPath.toLowerCase(), [inner, outer, "x"]]);
    assert.throws(() => launch("loop", [], env, cwd), /too many scripts/);
    fs.writeFileSync(inner, "#!/usr/bin/env no-such-program\n");
    assert.throws(() => launch("inner", [], env, cwd), /the script .*inner needs "no-such-program", which is not on PATH/);
  });

  test("Windows: a .cmd file needs the path of cmd.exe", { skip: !IS_WINDOWS }, () => {
    const env = { PATH: process.env.PATH };
    const { ComSpec } = process.env;
    try {
      for (const value of [undefined, "", "cmd.exe"]) {
        delete process.env.ComSpec;
        if (value !== undefined) process.env.ComSpec = value;
        assert.throws(() => launch("fixture-server", [], env, cwd), /needs cmd\.exe, and the variable ComSpec/);
        assert.equal(launch(process.execPath, [], env, cwd).command, process.execPath);
      }
    } finally {
      process.env.ComSpec = ComSpec;
    }
  });
});

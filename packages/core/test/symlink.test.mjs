// Symlinks must not let a tool read, list, search or write outside the working directory (#3).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { LocalExecutor, edit, glob, grep, read, write } from "@pure-agent/core";

const tmp = (name) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), name)));
const dir = tmp("pure-link-");
const outside = tmp("pure-outside-");
after(() => [dir, outside].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
fs.writeFileSync(path.join(outside, "secret.txt"), "TOPSECRET\n");
fs.writeFileSync(path.join(dir, "real.txt"), "inside\n");
fs.mkdirSync(path.join(dir, "sub"));

const exec = new LocalExecutor(dir);
const ctx = { exec, signal: new AbortController().signal, agent: "test", emit() {}, attach: () => () => {} };
const at = (...p) => path.join(dir, ...p);
const refused = /outside the working directory|can't be checked/;

/** Create a link and remove it when the test ends, pass or fail. */
function link(t, target, where, type) {
  fs.symlinkSync(target, where, type);
  t.after(() => fs.rmSync(where, { force: true }));
}
/** A file symlink; Windows refuses one without Developer Mode or admin rights, so skip there. */
function fileLink(t, target, where, type = "file") {
  try {
    link(t, target, where, type);
    return true;
  } catch (err) {
    if (err.code !== "EPERM") throw err;
    t.skip("no permission to create symlinks");
    return false;
  }
}
/** A directory link: a junction on Windows (no privileges needed), a "dir" symlink elsewhere. */
const dirLink = (t, target, where) => link(t, target, where, process.platform === "win32" ? "junction" : "dir");

describe("symlinks", () => {
  test("grep and glob skip a symlinked file that leads outside", async (t) => {
    if (!fileLink(t, path.join(outside, "secret.txt"), at("creds"))) return;
    assert.equal(await grep.run({ pattern: "TOPSECRET" }, ctx), "No matches.\n[skipped 1 link leading outside the working directory]");
    assert.doesNotMatch(await glob.run({ pattern: "*" }, ctx), /creds/);
    await assert.rejects(read.run({ path: "creds" }, ctx), refused);
  });

  test("grep and glob skip a symlinked dir that leads outside", async (t) => {
    dirLink(t, outside, at("cloud"));
    assert.doesNotMatch(await glob.run({ pattern: "**/*" }, ctx), /cloud/);
    // An executor that reports a linked dir as a dir and says nothing about links: walk must
    // still not descend into it.
    const following = Object.create(exec, {
      list: { value: async (p) => fs.readdirSync(p).map((name) => ({ name, dir: fs.statSync(path.join(p, name)).isDirectory() })) },
    });
    const fctx = { ...ctx, exec: following };
    assert.equal(await grep.run({ pattern: "TOPSECRET" }, fctx), "No matches.\n[skipped 1 link leading outside the working directory]");
    assert.doesNotMatch(await glob.run({ pattern: "**/*" }, fctx), /cloud/);
  });

  test("a walk stops at a fixed depth when an executor reports a loop as plain dirs", async () => {
    // Every directory contains itself again, and nothing says it is a link. The fake gives up after
    // 1000 listings, so a walk without a cap fails here instead of hanging the run.
    let listed = 0;
    const list = async () => {
      if (++listed > 1000) throw new Error("walked forever");
      return [{ name: "d", dir: true }];
    };
    const loop = { cwd: dir, platform: exec.platform, resolve: async (p) => p, list, readFile: async () => "" };
    assert.equal(await grep.run({ pattern: "x" }, { ...ctx, exec: loop }), "No matches.\n[skipped 1 directory 64 levels down]");
    assert.ok(listed <= 100, `listed ${listed} directories`);
  });

  test("read, write and edit refuse a path through a dir link that leads outside", async (t) => {
    dirLink(t, outside, at("mid"));
    await assert.rejects(read.run({ path: "mid/secret.txt" }, ctx), refused);
    await assert.rejects(write.run({ path: "mid/new.txt", content: "x" }, ctx), refused);
    await assert.rejects(edit.run({ path: "mid/secret.txt", old_text: "TOP", new_text: "x" }, ctx), refused);
    assert.equal(fs.existsSync(path.join(outside, "new.txt")), false);
    assert.equal(fs.readFileSync(path.join(outside, "secret.txt"), "utf8"), "TOPSECRET\n");
  });

  test("write refuses a dangling dir link whose target is outside", async (t) => {
    dirLink(t, path.join(outside, "newdir"), at("drop-dir"));
    await assert.rejects(write.run({ path: "drop-dir/x.txt", content: "x" }, ctx), refused);
    assert.equal(fs.existsSync(path.join(outside, "newdir")), false);
  });

  test("write refuses a dangling chain of links that ends outside", async (t) => {
    dirLink(t, path.join(outside, "gone"), at("chain-b"));
    dirLink(t, at("chain-b"), at("chain-a"));
    await assert.rejects(write.run({ path: "chain-a/x.txt", content: "x" }, ctx), refused);
    assert.equal(fs.existsSync(path.join(outside, "gone")), false);
  });

  test("a link loop is refused, without hanging", { timeout: 10_000 }, async (t) => {
    dirLink(t, at("loop-b"), at("loop-a"));
    dirLink(t, at("loop-a"), at("loop-b"));
    await assert.rejects(write.run({ path: "loop-a/x.txt", content: "x" }, ctx), refused);
    await assert.rejects(read.run({ path: "loop-a/x.txt" }, ctx), refused);
  });

  test("write refuses a dangling link with '..' after a name in its text", async (t) => {
    // "hop/../escaped.txt" reads as <cwd>/escaped.txt, but the OS goes through hop (outside) first.
    // A junction stores an absolute, normalized target, so this needs a real symlink.
    fs.mkdirSync(path.join(outside, "deep"), { recursive: true });
    dirLink(t, path.join(outside, "deep"), at("hop"));
    if (!fileLink(t, "hop/../escaped.txt", at("dotdot"))) return;
    await assert.rejects(write.run({ path: "dotdot", content: "x" }, ctx), refused);
    assert.equal(fs.existsSync(path.join(outside, "escaped.txt")), false);
    assert.equal(fs.existsSync(at("escaped.txt")), false);
  });

  test("write refuses a dangling file link whose target is outside", async (t) => {
    if (!fileLink(t, path.join(outside, "created.txt"), at("drop"))) return;
    await assert.rejects(write.run({ path: "drop", content: "x" }, ctx), refused);
    assert.equal(fs.existsSync(path.join(outside, "created.txt")), false);
  });

  test("a path that can't be checked is refused, not treated as missing", {
    skip: process.platform === "win32" || process.getuid?.() === 0,
  }, async (t) => {
    fs.mkdirSync(at("locked"));
    fs.chmodSync(at("locked"), 0o000);
    t.after(() => fs.chmodSync(at("locked"), 0o700));
    await assert.rejects(exec.resolve("locked/x.txt"), /can't be checked \(EACCES\)/);
  });

  test("links that stay inside still work", async (t) => {
    dirLink(t, at("sub"), at("sub-link"));
    t.after(() => fs.rmSync(at("sub", "y.txt"), { force: true }));
    assert.match(await write.run({ path: "sub-link/y.txt", content: "why\n" }, ctx), /Created/);
    assert.equal(fs.readFileSync(at("sub", "y.txt"), "utf8"), "why\n");
    assert.equal(await read.run({ path: "sub-link/y.txt" }, ctx), "1\twhy");
    assert.equal(await grep.run({ pattern: "why" }, ctx), "sub/y.txt:1: why");
    if (!fileLink(t, at("real.txt"), at("alias"))) return;
    assert.equal(await read.run({ path: "alias" }, ctx), "1\tinside");
    assert.equal(await grep.run({ pattern: "inside" }, ctx), "alias:1: inside\nreal.txt:1: inside");
    // A dangling link inside: writing through it creates its target, inside.
    link(t, at("sub", "made.txt"), at("later"), "file");
    await write.run({ path: "later", content: "made\n" }, ctx);
    assert.equal(fs.readFileSync(at("sub", "made.txt"), "utf8"), "made\n");
  });
});

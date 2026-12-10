// Symlinks must not let a tool read, list, search or write outside the working directory (#3).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { LocalExecutor, glob, grep, read, write } from "@pure-agent/core";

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

/** A file symlink; Windows refuses one without Developer Mode or admin rights, so skip there. */
function fileLink(t, target, link) {
  try {
    fs.symlinkSync(target, link, "file");
    return true;
  } catch (err) {
    if (err.code !== "EPERM") throw err;
    t.skip("no permission to create symlinks");
    return false;
  }
}
/** A directory link: a junction on Windows (no privileges needed), a symlink elsewhere. */
const dirLink = (target, link) => fs.symlinkSync(target, link, "junction");

describe("symlinks", () => {
  test("grep and glob skip a symlinked file that leads outside", async (t) => {
    if (!fileLink(t, path.join(outside, "secret.txt"), at("creds"))) return;
    assert.equal(await grep.run({ pattern: "TOPSECRET" }, ctx), "No matches.");
    assert.doesNotMatch(await glob.run({ pattern: "*" }, ctx), /creds/);
    await assert.rejects(read.run({ path: "creds" }, ctx), /outside the working directory/);
    fs.rmSync(at("creds"));
  });

  test("grep and glob skip a symlinked dir that leads outside", async () => {
    dirLink(outside, at("cloud"));
    assert.doesNotMatch(await glob.run({ pattern: "**/*" }, ctx), /cloud/);
    // An executor that reports a linked dir as a dir and says nothing about links: walk must
    // still not descend into it.
    const following = Object.create(exec, {
      list: { value: async (p) => fs.readdirSync(p).map((name) => ({ name, dir: fs.statSync(path.join(p, name)).isDirectory() })) },
    });
    const fctx = { ...ctx, exec: following };
    assert.equal(await grep.run({ pattern: "TOPSECRET" }, fctx), "No matches.");
    assert.doesNotMatch(await glob.run({ pattern: "**/*" }, fctx), /cloud/);
    fs.rmSync(at("cloud"));
  });

  test("write refuses a dangling dir link whose target is outside", async () => {
    dirLink(path.join(outside, "newdir"), at("drop-dir"));
    await assert.rejects(write.run({ path: "drop-dir/x.txt", content: "x" }, ctx), /outside the working directory/);
    assert.equal(fs.existsSync(path.join(outside, "newdir")), false);
    fs.rmSync(at("drop-dir"));
  });

  test("write refuses a dangling file link whose target is outside", async (t) => {
    if (!fileLink(t, path.join(outside, "created.txt"), at("drop"))) return;
    await assert.rejects(write.run({ path: "drop", content: "x" }, ctx), /outside the working directory/);
    assert.equal(fs.existsSync(path.join(outside, "created.txt")), false);
    fs.rmSync(at("drop"));
  });

  test("links that stay inside still work", async (t) => {
    dirLink(at("sub"), at("sub-link"));
    assert.match(await write.run({ path: "sub-link/y.txt", content: "why\n" }, ctx), /Created/);
    assert.equal(fs.readFileSync(at("sub", "y.txt"), "utf8"), "why\n");
    assert.equal(await read.run({ path: "sub-link/y.txt" }, ctx), "1\twhy");
    assert.equal(await grep.run({ pattern: "why" }, ctx), "sub/y.txt:1: why");
    if (!fileLink(t, at("real.txt"), at("alias"))) return;
    assert.equal(await read.run({ path: "alias" }, ctx), "1\tinside");
    assert.equal(await grep.run({ pattern: "inside" }, ctx), "alias:1: inside\nreal.txt:1: inside");
    // A dangling link inside: writing through it creates its target, inside.
    fs.symlinkSync(at("sub", "made.txt"), at("later"), "file");
    await write.run({ path: "later", content: "made\n" }, ctx);
    assert.equal(fs.readFileSync(at("sub", "made.txt"), "utf8"), "made\n");
  });
});

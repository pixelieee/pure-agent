// The glob and grep tools (tools/search.ts) in a folder that keeps them busy.
import assert from "node:assert/strict";
import { test } from "node:test";
import { glob, grep, ToolError } from "@pure-agent/core";

test("an interrupt ends glob and grep between the files of one folder", async () => {
  // Every file takes a while to match, and none does: without a pause, the interrupt would come after all of them.
  const list = async () => Array.from({ length: 5_000 }, (_, i) => ({ name: `${"a".repeat(200)}${i}`, dir: false, symlink: false }));
  const exec = { cwd: "/work", platform: "linux", list, resolve: async () => "/work", exists: async () => true };
  const pattern = `{${"*b,".repeat(600)}}`;
  for (const run of [(ctx) => glob.run({ pattern }, ctx), (ctx) => grep.run({ pattern: "x", glob: pattern }, ctx)]) {
    const stop = new AbortController();
    setImmediate(() => stop.abort());
    assert.match(await run({ exec, signal: stop.signal }), /interrupted, so the results are partial/);
  }
});

test("a glob that is too long is an error that says so", async () => {
  const pattern = `{${"a,".repeat(200_000)}}`;
  await assert.rejects(
    async () => glob.run({ pattern }, { exec: { platform: "linux" } }),
    (err) =>
      err instanceof ToolError && err.message === "The glob has 400,002 characters, and at most 2,000 are taken. Use a wider one, or several calls.",
  );
});

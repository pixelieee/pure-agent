// The user's own instruction file (config/user-instructions.ts), and its requests over --rpc.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { readUserInstructions, saveUserInstructions } from "../dist/config/user-instructions.js";
import { api, client, tmp } from "./cli-harness.mjs";

/** Two homes, and the files that may be in them. */
function homes() {
  const [home, userHome] = [tmp(), tmp()];
  fs.mkdirSync(path.join(userHome, ".agents"));
  return { home, userHome, own: path.join(home, "AGENTS.md"), shared: path.join(userHome, ".agents", "AGENTS.md") };
}

describe("the user's instruction file", () => {
  test("is pure's own, or the shared one when only that one says something", () => {
    const { home, userHome, own, shared } = homes();
    const read = () => readUserInstructions(home, userHome);
    assert.deepEqual(read(), { file: own, text: "", version: null });
    fs.writeFileSync(shared, "shared");
    assert.deepEqual([read().file, read().text], [shared, "shared"]);
    fs.writeFileSync(own, " \n");
    assert.equal(read().file, shared, "a blank one does not count");
    fs.writeFileSync(own, "own");
    assert.deepEqual([read().file, read().text], [own, "own"]);
  });

  test("a change goes to the file that was read, and not over a newer text", () => {
    const { home, userHome, own, shared } = homes();
    fs.writeFileSync(shared, "one");
    const { version } = readUserInstructions(home, userHome);
    assert.equal(saveUserInstructions(home, "two", version, userHome).text, "two");
    assert.deepEqual([fs.readFileSync(shared, "utf8"), fs.existsSync(own)], ["two", false]);
    assert.throws(() => saveUserInstructions(home, "three", version, userHome), /has changed since it was read; nothing was saved/);
    fs.writeFileSync(own, "mine");
    const seen = readUserInstructions(home, userHome).version;
    fs.writeFileSync(own, "mine, edited");
    assert.throws(() => saveUserInstructions(home, "three", seen, userHome), /has changed since/);
    assert.deepEqual([fs.readFileSync(own, "utf8"), fs.readFileSync(shared, "utf8")], ["mine, edited", "two"]);
  });

  test("a byte order mark is no part of the text, and stays in the file", () => {
    const { home, userHome, own } = homes();
    fs.writeFileSync(own, "\ufeffone");
    const { text, version } = readUserInstructions(home, userHome);
    assert.equal(text, "one");
    assert.equal(saveUserInstructions(home, "two", version, userHome).text, "two");
    assert.equal(fs.readFileSync(own, "utf8"), "\ufefftwo");
    // It counts for the size of the file, so one that could not be read again is not written.
    const seen = readUserInstructions(home, userHome).version;
    assert.throws(() => saveUserInstructions(home, "a".repeat(1024 * 1024), seen, userHome), /the text is over 1 MiB/);
    assert.equal(fs.readFileSync(own, "utf8"), "\ufefftwo");
  });

  test("one that could not be written back whole is refused", () => {
    const { home, userHome, own } = homes();
    for (const [bytes, error] of [
      [Buffer.from([0x61, 0xff, 0x62]), /not in UTF-8/],
      [Buffer.alloc(1024 * 1024 + 1, "a"), /over 1 MiB/],
    ]) {
      fs.writeFileSync(own, bytes);
      assert.throws(() => readUserInstructions(home, userHome), error);
      assert.throws(() => saveUserInstructions(home, "x", null, userHome), error);
      assert.deepEqual(fs.readFileSync(own), bytes);
    }
    assert.throws(() => saveUserInstructions(home, "a".repeat(1024 * 1024 + 1), null, userHome), /the text is over 1 MiB/);
  });

  test("--rpc: a client reads it and writes it, and the next task has it", async () => {
    const { home, userHome, own } = homes();
    const bodies = [];
    api.reply = (body) => (bodies.push(JSON.stringify(body)), { text: "ok" });
    const c = await client(["-C", tmp()], { PURE_HOME: home, HOME: userHome, USERPROFILE: userHome });
    const { req: _, ...none } = await c.ask({ type: "user_instructions" });
    assert.deepEqual(none, { type: "user_instructions", file: own, text: "", version: null });
    const saved = await c.ask({ type: "save_user_instructions", text: "Answer in rhymes.\n", version: null });
    assert.deepEqual([saved.type, saved.text], ["user_instructions", "Answer in rhymes.\n"]);
    assert.match(saved.version, /^[0-9a-f]{64}$/);
    await c.run("go");
    assert.match(bodies[0], /Answer in rhymes/);
    assert.match((await c.ask({ type: "save_user_instructions", text: "x" })).message, /needs a string "text", and the "version"/);
    assert.match((await c.ask({ type: "save_user_instructions", text: "x", version: null })).message, /has changed since it was read/);
    assert.equal(fs.readFileSync(own, "utf8"), "Answer in rhymes.\n");
    await c.close();
  });
});

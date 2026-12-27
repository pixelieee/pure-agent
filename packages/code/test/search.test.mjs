// Finding words in saved conversations (session/search.ts), and the `search` request of --rpc.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { searchRequest } from "../dist/modes/rpc-search.js";
import { searchSessions } from "../dist/session/search.js";
import { SessionStore } from "../dist/session/store.js";
import { api, client, tmp } from "./cli-harness.mjs";

const user = (content) => ({ type: "user", content });
const answer = (...content) => ({
  type: "model_response",
  message: { role: "assistant", content, stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } },
});
const text = (t) => ({ type: "text", text: t });
/** A store with these conversations, the first the oldest. */
function saved(conversations, home = tmp()) {
  const store = new SessionStore(home, tmp());
  let time = 1_000;
  for (const [id, log] of Object.entries(conversations)) {
    store.save(id, log, "m", 1);
    const meta = path.join(store.dir, `${id}.meta.json`);
    fs.writeFileSync(meta, JSON.stringify({ ...JSON.parse(fs.readFileSync(meta, "utf8")), updated: (time += 1_000) }));
    fs.utimesSync(store.file(id), time / 1_000, time / 1_000);
  }
  return store;
}
const search = (stores, words, limit = 40, signal = new AbortController().signal) => searchSessions([stores].flat(), words, limit, signal);

describe("searchSessions()", () => {
  test("every word in one message, in any case, newest first; one hit each, at its newest message", async () => {
    const store = saved({
      old: [user("Fix the JSON parser"), answer(text("The parser is fixed."))],
      apart: [user("a parser"), answer(text("some json"))],
      new: [user("json"), answer(text("The Parser reads JSON.")), user("the json parser again"), answer(text("done"))],
    });
    const { hits, more, cut } = await search(store, "  json PARSER json ");
    assert.deepEqual([hits.map((h) => h.id), more, cut], [["new", "old"], false, 0]);
    assert.deepEqual(hits[0], {
      id: "new",
      cwd: store.cwd,
      title: "json",
      updated: 4_000,
      role: "user",
      event: 3,
      line: "the json parser again",
      marks: [
        [4, 8],
        [9, 15],
      ],
    });
    assert.deepEqual(
      (await search(store, "reads")).hits.map((h) => [h.role, h.event]),
      [["assistant", 1]],
    );
    assert.deepEqual((await search(store, "nowhere")).hits, []);
  });

  test("signs count as they are, also those that JSON or a pattern writes in another way", async () => {
    const store = saved({ a: [user('say "hi" (now) c:\\dir a.c 你好世界')], b: [user("say hi now abc")] });
    for (const words of ['"hi"', "(now)", "c:\\dir", "a.c", "好世"])
      assert.deepEqual(
        (await search(store, words)).hits.map((h) => h.id),
        ["a"],
        words,
      );
  });

  test("the line is cut around the words, on one line", async () => {
    const long = `${"before ".repeat(50)}\n\nneedle ${"after ".repeat(50)}`;
    const store = saved({ spaces: [user(long)], none: [user(`${"字".repeat(300)}needle${"字".repeat(300)}`)] });
    for (const { line, marks } of (await search(store, "needle")).hits) {
      assert.equal(line.slice(...marks[0]), "needle");
      assert.ok(line.length <= 200 && !line.includes("\n"));
    }
  });

  test("tool calls are not searched; a given name is, and a damaged log does not end the search", async () => {
    const call = answer({ type: "tool_use", id: "t", name: "shell", input: { command: "secretword" } });
    const store = saved({ tool: [user("run it"), call], named: [user("x")], damaged: [user("findme")] });
    store.rename("named", "About findme");
    fs.writeFileSync(store.file("damaged"), "{ broken\n{}\n");
    assert.deepEqual((await search(store, "secretword")).hits, []);
    const { hits } = await search(store, "findme");
    assert.deepEqual(hits.map((h) => [h.id, h.role, "event" in h]).sort(), [
      ["damaged", "title", false],
      ["named", "title", false],
    ]);
  });

  test("stops at the limit, and when it is given up", async () => {
    const store = saved({ a: [user("word")], b: [user("word")], c: [user("word")] });
    const { hits, more } = await search([store, store], "word", 2);
    assert.deepEqual([hits.map((h) => h.id), more], [["c", "b"], true]);
    assert.equal((await search(store, "word", 3)).more, false);
    const stop = new AbortController();
    const running = search(store, "word", 40, stop.signal);
    stop.abort(new Error("given up"));
    await assert.rejects(running, /given up/);
  });
});

test("--rpc search: a new search ends the one that still runs", async () => {
  const ctx = { session: { store: saved({ a: [user("rare words")] }) } };
  const request = searchRequest();
  const run = () => request.run(ctx, { type: "search", text: "rare" }, undefined, new AbortController().signal);
  const first = run(); // it has a file to read, so it still runs when the next one starts
  const second = run();
  await assert.rejects(first, /another search was started/);
  assert.equal((await second).hits.length, 1);
});

test("--rpc search: the hit's `event` is its place in what `open` gives; another directory; what it refuses", async () => {
  const [home, cwd] = [tmp(), tmp()];
  const other = saved({ elsewhere: [user("rare words there")] }, home);
  api.reply = ({ messages }) => ({ text: `answer ${messages.length}: a rare thing` });
  const c = await client(["-C", cwd, "--save"], { PURE_HOME: home });
  await c.run("one");
  await c.run("two");
  const { hits, type } = await c.ask({ type: "search", text: "RARE answer" });
  assert.deepEqual([type, hits.length, hits[0].cwd, hits[0].title], ["search", 1, cwd, "one"]);
  const { events } = await c.ask({ type: "open", id: hits[0].id });
  assert.deepEqual([events[hits[0].event].type, events[hits[0].event].delta], ["text", hits[0].line]);
  assert.match(hits[0].line, /answer 3/);
  assert.equal((await c.ask({ type: "search", text: "rare", cwds: [cwd, other.cwd] })).hits.length, 2);

  for (const [line, error] of [
    [{}, /needs a non-empty string "text"/],
    [{ text: "x", cwds: ["relative"] }, /absolute paths as "cwds"/],
    [{ text: "x", cwds: Array(1001).fill(cwd) }, /at most 1000 directories/],
    [{ text: "x", limit: 0 }, /"limit" is a number from 1 to 200/],
  ])
    assert.match((await c.ask({ type: "search", ...line })).message, error);
  await c.close();
});

// What `pure --rpc` does with side questions, messages answered at once, pictures and the checklist.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { api, client, jsonRun, start, tmp, toolThenDone } from "./cli-harness.mjs";

/** A picture, as far as pure looks at it: the first bytes are a PNG's. */
const data = Buffer.from("\x89PNG\r\n\x1a\n and more", "latin1").toString("base64");

describe("--rpc: side questions, pictures and the checklist", () => {
  test("aside: answered while the task goes on, and nothing of it is kept", async () => {
    const bodies = [];
    api.reply = (body) => {
      bodies.push(body);
      const last = JSON.stringify(body.messages.at(-1));
      return last.includes("side question")
        ? { text: "in a.ts" }
        : toolThenDone({ id: "t1", name: "write", input: { path: "x.txt", content: "x" } })(body);
    };
    const c = await client(["-C", tmp()]);
    assert.equal((await c.ask({ type: "aside" })).message, 'aside needs a non-empty string "content"');
    c.send({ type: "prompt", content: "go" });
    await c.event("approval_request");
    assert.deepEqual(await c.ask({ type: "aside", content: "where is it?" }), { type: "aside", text: "in a.ts", tools: [], req: 2 });
    c.send({ type: "approve", id: "t1", allow: false });
    await c.event("done");
    assert.ok(!JSON.stringify(bodies.at(-1).messages).includes("where is it?"));
    assert.equal((await c.ask({ type: "aside", content: "and now?", steer: true })).message, "nothing is running");
    await c.close();
  });

  test("aside with steer: answered at once, then the task gets the message with what was said, also after a failed answer", async () => {
    let fail = false;
    const bodies = [];
    api.reply = (body) => {
      bodies.push(body);
      const last = JSON.stringify(body.messages.at(-1));
      if (last.includes("quick first reply")) return fail ? { status: 400, error: "no" } : { text: "On it." };
      return toolThenDone({ id: "t1", name: "write", input: { path: "x.txt", content: "x" } })(body);
    };
    for (fail of [false, true]) {
      const c = await client(["-C", tmp()]);
      c.send({ type: "prompt", content: "go" });
      await c.event("approval_request");
      const reply = await c.ask({ type: "aside", content: "rename it too", steer: true });
      assert.equal(reply.type, fail ? "error" : "aside");
      c.send({ type: "approve", id: "t1", allow: false });
      await c.event("done");
      const sent = JSON.stringify(bodies.at(-1).messages);
      assert.ok(sent.includes("rename it too"));
      assert.equal(sent.includes("You already replied") && sent.includes("On it."), !fail);
      await c.close();
    }
  });

  test("aside with stream: the words come before the whole answer, which is the same without it", async () => {
    api.reply = (body) =>
      JSON.stringify(body.messages.at(-1)).includes("main task continues")
        ? { text: "On it." }
        : toolThenDone({ id: "t1", name: "write", input: { path: "x.txt", content: "x" } })(body);
    const c = await client(["-C", tmp()]);
    c.send({ type: "prompt", content: "go" });
    await c.event("approval_request");
    const lines = async (more) => {
      c.send({ type: "aside", content: "and x?", req: "a", ...more });
      const from = c.seen.length;
      await c.until((l) => l.req === "a" && l.type !== "aside_text");
      return c.seen.slice(from).filter((l) => l.req === "a");
    };
    const whole = { type: "aside", text: "On it.", tools: [], req: "a" };
    const word = { type: "aside_text", delta: "On it.", req: "a" };
    assert.deepEqual(await lines({}), [whole]);
    assert.deepEqual(await lines({ stream: true }), [word, whole]);
    assert.deepEqual(await lines({ stream: true, steer: true }), [word, { ...whole, steered: true }]);
    assert.equal((await lines({ stream: 1 }))[0].message, '"stream" is true or false');
    c.send({ type: "approve", id: "t1", allow: false });
    await c.event("done");
    await c.close();
  });

  test("pictures go to the model before the text, and bad ones are refused", async () => {
    const bodies = [];
    api.reply = (body) => {
      bodies.push(body);
      return { text: "seen" };
    };
    const c = await client(["-C", tmp()]);
    await c.run("what is it?", { images: [{ media_type: "image/png", data }] });
    const picture = { type: "image", source: { type: "base64", media_type: "image/png", data } };
    assert.deepEqual(c.seen.find((l) => l.event?.type === "user").event.content, [picture, { type: "text", text: "what is it?" }]);
    assert.ok(JSON.stringify(bodies[0]).includes(data));
    for (const images of ["x", [{}], [{ media_type: "image/svg+xml", data }], [{ media_type: "image/png", data: "no base64!" }]]) {
      const r = await c.ask({ type: "prompt", content: "again", images });
      assert.equal(r.type, "error");
    }
    assert.equal(bodies.length, 1);
    await c.run("", { images: [{ media_type: "image/png", data }] });
    assert.deepEqual(c.seen.findLast((l) => l.event?.type === "user").event.content, [picture]);
    await c.close();
  });

  test("pictures go along with steer and aside (#265)", async () => {
    const bodies = [];
    api.reply = (body) => {
      bodies.push(body);
      if (JSON.stringify(body.messages.at(-1)).includes("side question")) return { text: "a cat" };
      if (JSON.stringify(body.messages.at(-1)).includes("quick first reply")) return { status: 400, error: "no" };
      return toolThenDone({ id: "t1", name: "write", input: { path: "x.txt", content: "x" } })(body);
    };
    const c = await client(["-C", tmp()]);
    c.send({ type: "prompt", content: "go" });
    await c.event("approval_request");
    const picture = { type: "image", source: { type: "base64", media_type: "image/png", data } };
    const images = [{ media_type: "image/png", data }];
    assert.equal((await c.ask({ type: "aside", content: "what is it?", images })).text, "a cat");
    assert.deepEqual(
      bodies
        .at(-1)
        .messages.at(-1)
        .content.find((b) => b.type === "image")?.source,
      picture.source,
    );
    assert.equal((await c.ask({ type: "aside", content: "", images, steer: true })).steered, true);
    c.send({ type: "steer", content: "and this", images });
    c.send({ type: "approve", id: "t1", allow: false });
    await c.event("done");
    assert.deepEqual(
      c.seen.filter((l) => l.event?.type === "user" && l.event.steer).map((l) => l.event.content),
      [[picture], [picture, { type: "text", text: "and this" }]],
    );
    await c.close();
  });

  test("--checklist: the model gets the tool, no approval is asked, and other modes do without", async () => {
    const steps = [
      { text: "look", status: "done" },
      { text: "fix", status: "active" },
    ];
    const bodies = [];
    api.reply = (body) => {
      bodies.push(body);
      return toolThenDone({ id: "t1", name: "checklist", input: { steps } })(body);
    };
    const c = await client(["-C", tmp(), "--checklist"]);
    assert.ok(c.ready.tools.includes("checklist"));
    await c.run("go");
    assert.deepEqual(c.seen.find((l) => l.event?.type === "tool_call").event.input, { steps });
    assert.equal(c.seen.find((l) => l.event?.type === "tool_result").event.output, "Shown. 1 of 2 left.");
    assert.ok(!c.seen.some((l) => l.event?.type === "approval_request"));
    await c.close();
    const plain = await client(["-C", tmp()]);
    assert.ok(!plain.ready.tools.includes("checklist"));
    await plain.close();
    const p = start(["--checklist", "go"]);
    assert.equal(await p.exited, 2);
    assert.match(p.stderr(), /--checklist needs --rpc/);
  });

  test("--checklist: the model is reminded of the list, and to talk, only where it has the tool", async () => {
    /** Whether a model that lists the folder four times is asked for a list. */
    const asked = async (more = [], narrate) => {
      const home = tmp();
      if (narrate !== undefined) fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ narrate }));
      let n = 0;
      let said = "";
      api.reply = (body) => {
        said = JSON.stringify(body.messages);
        return ++n <= 4 ? { tool: { id: `t${n}`, name: "ls", input: { path: "." } } } : { text: "done" };
      };
      const c = await client(["-C", tmp(), ...more], { PURE_HOME: home });
      await c.run("go");
      const has = c.ready.tools.includes("checklist");
      await c.close();
      assert.equal(n, 5);
      return {
        has,
        asked: said.includes("sees no steps of this task yet"),
        talks: /have not answered the user's message yet|sentence or two/.test(said),
      };
    };
    const list = ["--checklist"];
    assert.deepEqual(await asked(list), { has: true, asked: true, talks: true });
    assert.deepEqual(await asked([...list, "--tools", "ls,read"]), { has: false, asked: false, talks: false });
    // The setting goes first: turned off nothing asks for words, not the list's reminder either.
    assert.deepEqual(await asked(list, false), { has: true, asked: true, talks: false });
    assert.deepEqual(await asked([], true), { has: false, asked: false, talks: true });
    // What a swarm's worker says is for its lead.
    assert.deepEqual(await asked(["--worker"], true), { has: false, asked: false, talks: false });
  });

  test("a one-shot run that nobody reads along gets no reminder to talk, whatever the setting says", async () => {
    const home = tmp();
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ narrate: true }));
    let said = "";
    api.reply = (body) => {
      said += JSON.stringify(body.messages);
      return { text: "done" };
    };
    await jsonRun(["-C", tmp(), "go"], { PURE_HOME: home });
    assert.match(said, /"go"/);
    assert.doesNotMatch(said, /answer first, before any call/);
  });

  test("--checklist: a sub-agent does not get the tool (#263)", async () => {
    const bodies = [];
    api.reply = (body) => {
      bodies.push(body);
      const input = { agent: "general", task: "look around" }; // it takes the tools of its caller
      return bodies.length === 1 ? { tool: { id: "t1", name: "agent", input } } : { text: "done" };
    };
    const c = await client(["-C", tmp(), "--checklist"]);
    await c.run("go");
    const [lead, sub] = bodies.map((b) => b.tools.map((t) => t.name));
    assert.ok(lead.includes("checklist") && lead.includes("agent"));
    assert.ok(sub.includes("read") && !sub.includes("agent") && !sub.includes("checklist"));
    await c.close();
  });

  test("aside with steer: an answer that comes late starts a task, but not after a stop or in another conversation (#262)", async () => {
    const [asked, tasks] = [[], []];
    let held;
    api.reply = (body) => {
      const last = JSON.stringify(body.messages.at(-1));
      if (last.includes("quick first reply")) return (asked.shift()(), new Promise((r) => (held = () => r({ text: "On it." }))));
      tasks.push(last);
      return body.messages.length === 1 ? { tool: { id: "t1", name: "write", input: { path: "x.txt", content: "x" } } } : { text: "done" };
    };
    /** Sends the message while a task waits for an approval, then `end`s the task; the answer comes after that. */
    const late = async (end) => {
      const c = await client(["-C", tmp()]);
      c.send({ type: "prompt", content: "go" });
      await c.event("approval_request");
      const sent = new Promise((r) => asked.push(r));
      c.send({ type: "aside", content: "rename it too", steer: true, req: "late" });
      await sent;
      await end(c);
      held();
      const reply = c.seen.find((l) => l.req === "late") ?? (await c.until((l) => l.req === "late"));
      return { c, steered: reply.steered };
    };
    const finish = async (c) => (c.send({ type: "approve", id: "t1", allow: false }), await c.event("done"));

    const first = await late(finish);
    assert.equal(first.steered, true);
    await first.c.event("done");
    assert.match(tasks.at(-1), /rename it too/);
    await first.c.close();

    tasks.length = 0;
    const stop = async (c) => (c.send({ type: "interrupt" }), await c.event("done"));
    const leave = async (c) => (await finish(c), await c.ask({ type: "reset" }));
    for (const end of [stop, leave]) {
      const { c, steered } = await late(end);
      assert.equal(steered, false);
      assert.equal((await c.ask({ type: "state" })).running, false);
      await c.close();
    }
    assert.doesNotMatch(tasks.join(), /rename it too/);
  });

  test("aside with steer: two messages reach the task in the order they were sent (#262)", async () => {
    const held = {};
    const asked = {};
    const both = Promise.all(["one", "two"].map((n) => new Promise((r) => (asked[n] = r))));
    let sent;
    api.reply = (body) => {
      const last = JSON.stringify(body.messages.at(-1));
      if (last.includes("quick first reply")) {
        const n = last.includes("message one") ? "one" : "two";
        return new Promise((r) => ((held[n] = () => r({ text: `re ${n}` })), asked[n]()));
      }
      sent = JSON.stringify(body.messages);
      return toolThenDone({ id: "t1", name: "write", input: { path: "x.txt", content: "x" } })(body);
    };
    const c = await client(["-C", tmp()]);
    c.send({ type: "prompt", content: "go" });
    await c.event("approval_request");
    for (const n of ["one", "two"]) c.send({ type: "aside", content: `message ${n}`, steer: true, req: n });
    await both;
    held.two();
    held.one();
    await c.until((l) => l.req === "two");
    c.send({ type: "approve", id: "t1", allow: false });
    await c.event("done");
    assert.ok(sent.indexOf("message one") > 0 && sent.indexOf("message one") < sent.indexOf("message two"));
    await c.close();
  });
});

// Compaction: overflow recovery, compact(), the epoch fold, re-injection, hooks, replay and the output clamp.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { ChatProvider, ContextOverflowError, estimateMessages, estimateTokens, noticeBlock, ResponsesProvider } from "@pure-agent/ai";
import { Agent, fold, fromJSONL, outputCap, ToolError, toJSONL } from "@pure-agent/core";
import { stubServer } from "../../../test/helpers.mjs";

const usage = { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const reply = (content, stop_reason = "end_turn") => ({ id: "m", type: "message", role: "assistant", model: "fake", content, stop_reason, usage });
const say = (t) => reply([{ type: "text", text: t }]);
/** A reply in the summary's sections. */
const summary = (t) => say(`## Goal\n${t}\n## Progress\n### Done\n- read\n## Next Steps\n- go on`);
const call = (id, name, input = {}) => reply([{ type: "tool_use", id, name, input }], "tool_use");
const overflow = () => new ContextOverflowError("fake", "prompt is too long: 5000 tokens > 4000 maximum", { status: 400, tokens: 5000, limit: 4000 });

/** A log as older versions wrote it: they kept an id that a model API gave to every call. */
const sameIds = (log, id = "x") => {
  const same = (e) => (e.type === "tool_result" || e.type === "approval" ? { ...e, id } : e);
  const calls = (e) => ({ ...e, message: { ...e.message, content: e.message.content.map((b) => (b.type === "tool_use" ? { ...b, id } : b)) } });
  return log.map((e) => (e.type === "model_response" ? calls(e) : same(e)));
};

/** A provider whose replies come from `script(request, n)`; it may throw. */
function fake(script) {
  const requests = [];
  return {
    requests,
    provider: {
      name: "fake",
      async sample(req) {
        requests.push({ ...structuredClone({ ...req, tools: [] }), tools: req.tools.map((t) => ({ name: t.name })) });
        return script(req, requests.length);
      },
    },
  };
}

const big = {
  name: "big",
  description: "Returns a long text.",
  permission: "read",
  inputSchema: { type: "object" },
  run: async () => "x".repeat(4000),
};
const lastText = (m) =>
  [m.content]
    .flat()
    .map((b) => (typeof b === "string" ? b : (b.text ?? "")))
    .join("\n");
const isSummaryRequest = (req) => req.system.startsWith("You summarize") || /compact the conversation so far/i.test(lastText(req.messages.at(-1)));

/** Two tool calls and an answer for the first prompt, then whatever `then` says. */
function scripted(then) {
  return fake((req, n) => {
    if (n === 1) return call("t1", "big");
    if (n === 2) return call("t2", "big");
    if (n === 3) return say("done 1");
    return then(req, n);
  });
}

describe("overflow recovery", () => {
  test("a request that does not fit is compacted once and sent again", async () => {
    const f = scripted((_req, n) => {
      if (n === 4) throw overflow();
      if (n === 5) return summary("SUMMARY: read two big files.");
      return say("done 2");
    });
    const agent = new Agent({ provider: f.provider, tools: [big] });
    await agent.run("first task");
    const r = await agent.run("second task");
    assert.equal(r.stopReason, "end_turn");
    assert.equal(r.result, "done 2");
    assert.equal(r.usage.inputTokens, 200, "the summary request counts; the refused one had no usage");

    // The summary request: the same system prompt and tools, the conversation before the cut, then the instruction.
    const [failed, asked, retry] = f.requests.slice(3);
    assert.equal(asked.system, failed.system);
    assert.deepEqual(
      asked.tools.map((t) => t.name),
      ["big"],
    );
    assert.deepEqual(asked.messages.slice(0, -1), failed.messages.slice(0, asked.messages.length - 1), "a prefix of the last request");
    assert.match(
      lastText(asked.messages.at(-1)),
      /^Stop here: do not answer[\s\S]*compact the conversation so far[\s\S]*## Goal[\s\S]*Do not call tools/,
    );

    const rec = agent.log.find((e) => e.type === "compaction");
    assert.equal(rec.ok, true);
    assert.equal(rec.trigger, "overflow");
    assert.ok(rec.tokensAfter < rec.tokensBefore);
    assert.equal(agent.log[rec.firstKept].type, "model_response", "the cut is before the short answer: the big results go");
    // The retried request opens with the summary and the quoted prompt, then the kept answer and the new prompt.
    const head = lastText(retry.messages[0]);
    assert.match(head, /This conversation was compacted[\s\S]*SUMMARY: read two big files/);
    assert.match(head, /<user_message>\nfirst task\n<\/user_message>/);
    assert.equal(retry.messages[1].role, "assistant");
    assert.equal(retry.messages[2].content, "second task");
    assert.ok(!JSON.stringify(retry.messages).includes("x".repeat(100)), "the big outputs are gone");
    assert.deepEqual(agent.history, retry.messages.concat([{ role: "assistant", content: [{ type: "text", text: "done 2" }] }]));
    assert.ok(
      agent.log.some((e) => e.type === "tool_result" && e.output.length === 4000),
      "the raw log keeps everything",
    );
  });

  test("a second overflow, or compaction: false, fails the run", async () => {
    const twice = scripted((req) => {
      if (isSummaryRequest(req)) return summary("SUMMARY");
      throw overflow();
    });
    const a = new Agent({ provider: twice.provider, tools: [big] });
    await a.run("first task");
    await assert.rejects(
      a.run("second task"),
      (err) => err instanceof ContextOverflowError && /still did not fit after compacting/.test(err.message) && err.limit === 4000,
    );

    const off = scripted(() => {
      throw overflow();
    });
    const b = new Agent({ provider: off.provider, tools: [big], compaction: false });
    await b.run("first task");
    await assert.rejects(b.run("second task"), (err) => err instanceof ContextOverflowError && /prompt is too long/.test(err.message));
    assert.equal(off.requests.length, 4, "no summary request");
  });

  test("the fallback summarizer: no tools, outputs clipped, when the first summary fails its checks", async () => {
    const f = scripted((_req, n) => {
      if (n === 4) throw overflow();
      if (n === 5) return call("t3", "big"); // a tool call is not a summary
      if (n === 6) return summary("SUMMARY from text");
      return say("done 2");
    });
    const agent = new Agent({ provider: f.provider, tools: [big] });
    await agent.run("first task");
    await agent.run("second task");
    const second = f.requests[5];
    assert.deepEqual(second.tools, []);
    assert.equal(second.maxTokens, 1_024, "the 4,000-token limit from the overflow leaves only the output floor");
    assert.match(second.system, /^You summarize a conversation/);
    const body = lastText(second.messages[0]);
    assert.match(body, /User: first task/);
    assert.match(body, /Result of big: x{2000} \[\.\.\. 2000 more characters\]/);
    assert.equal(agent.log.find((e) => e.type === "compaction").fallback, true);
  });

  test("a reply that answers the last question instead of summarizing goes to the fallback", async () => {
    const f = scripted((_req, n) => {
      if (n === 4) throw overflow();
      if (n === 5) return say("`aurora-7`"); // what a real model did with the instruction as a notice
      if (n === 6) return summary("SUMMARY from text");
      return say("done 2");
    });
    const agent = new Agent({ provider: f.provider, tools: [big] });
    await agent.run("first task");
    await agent.run("second task");
    const asked = f.requests[4];
    assert.equal(asked.messages.at(-1).role, "user");
    assert.ok(!lastText(asked.messages.at(-1)).includes("<notice"), "the instruction is a message of its own, not a notice");
    const rec = agent.log.find((e) => e.type === "compaction");
    assert.equal(rec.fallback, true);
    assert.match(lastText(agent.history[0]), /SUMMARY from text/);
  });

  test("a response cut at the context window: its tool call never runs, and the next request is compacted first", async () => {
    let ran = 0;
    const counted = { ...big, run: async () => (ran++, "x".repeat(4000)) };
    const f = scripted((_req, n) => {
      if (n === 4)
        return reply(
          [
            { type: "text", text: "partial" },
            { type: "tool_use", id: "t9", name: "big", input: {} },
          ],
          "model_context_window_exceeded",
        );
      if (n === 5) return summary("SUMMARY");
      return say("done 2");
    });
    const agent = new Agent({ provider: f.provider, tools: [counted], compaction: { contextWindow: 100_000 } });
    await agent.run("first task");
    ran = 0;
    const r = await agent.run("second task");
    assert.equal(ran, 0);
    assert.match(agent.log.find((e) => e.type === "tool_result" && e.id === "t9").output, /cut off/);
    assert.ok(isSummaryRequest(f.requests[4]));
    assert.equal(r.result, "done 2");
  });

  test("a message sent during an answer that is cut off goes on with the task; after one cut at the context window it is compacted first", async () => {
    for (const [reason, compacts] of [
      ["model_context_window_exceeded", true],
      ["max_tokens", false],
    ]) {
      let run;
      const f = scripted((req, n) => {
        if (isSummaryRequest(req)) return summary("SUMMARY");
        if (n !== 4) return say("done");
        run.send({ type: "steer", content: "also this" });
        return reply([{ type: "text", text: "partial" }], reason);
      });
      const agent = new Agent({ provider: f.provider, tools: [big], compaction: { contextWindow: 100_000 } });
      await agent.run("first task");
      run = agent.stream("second task");
      const r = await run.result;
      assert.deepEqual([r.stopReason, r.result], ["end_turn", "done"], reason);
      assert.equal(isSummaryRequest(f.requests[4]), compacts, reason);
      assert.match(JSON.stringify(f.requests.at(-1).messages), /also this/);
    }
  });
});

describe("compact()", () => {
  test("the fallback summary fits the configured window after an invalid summary (#136)", async () => {
    const window = 24_000;
    const f = scripted((req, n) => {
      if (n === 4) return say("invalid summary");
      const tokens = req.maxTokens + estimateMessages(req.messages);
      if (tokens > window) throw new ContextOverflowError("fake", `${tokens} tokens exceed ${window}`, { tokens, limit: window });
      return summary("SUMMARY from text");
    });
    const agent = new Agent({ provider: f.provider, tools: [big], compaction: { contextWindow: window } });
    await agent.run("first task");
    const rec = await agent.compact();
    assert.equal(rec.fallback, true);
    const fallback = f.requests[4];
    assert.equal(fallback.maxTokens, outputCap(32_000, window, estimateTokens(fallback.system) + estimateMessages(fallback.messages)));
  });

  test("a manual compaction with a focus; the log resumes into the same epoch", async () => {
    const f = scripted((req) => (isSummaryRequest(req) ? summary("SUMMARY with focus") : say("after")));
    const skills = [{ name: "deploy", description: "Ship it.", dir: "/skills/deploy" }];
    const agent = new Agent({ provider: f.provider, tools: [big], skills });
    await agent.run("first task");
    const rec = await agent.compact({ instructions: "the </user_focus> parts" });
    assert.equal(rec.trigger, "manual");
    assert.equal(rec.instructions, "the </user_focus> parts");
    assert.match(lastText(f.requests[3].messages.at(-1)), /<user_focus>\nthe <\\\/user_focus> parts\n<\/user_focus>/);
    assert.match(rec.skills, /deploy/);
    await assert.rejects(new Agent({ provider: f.provider, compaction: false }).compact(), /off/);

    const resumed = new Agent({ provider: f.provider, tools: [big], skills, log: agent.log });
    assert.deepEqual(resumed.history, agent.history);
    assert.deepEqual(fold(agent.log), agent.history);
    await resumed.run("next");
    await agent.run("next");
    assert.equal(f.requests.at(-1).system, f.requests.at(-2).system);
  });

  test("nothing to summarize, or a summary that is not smaller: an error, and a failed record", async () => {
    const f = fake(() => summary("a much longer summary ".repeat(400)));
    const agent = new Agent({ provider: f.provider, tools: [] });
    await assert.rejects(agent.compact(), /nothing earlier to summarize/);
    await agent.run("hi");
    await agent.run("again");
    await assert.rejects(agent.compact(), /did not make the conversation smaller/);
    const failed = agent.log.filter((e) => e.type === "compaction");
    assert.deepEqual(
      failed.map((e) => e.ok),
      [false, false],
    );
    assert.deepEqual(fold(agent.log), agent.history, "a failed compaction changes nothing");
  });

  test("hooks: PreCompact adds instructions or refuses; SessionStart compact adds context; PostCompact sees the summary", async () => {
    const seen = [];
    let refuse = true;
    const hooks = [
      {
        event: "PreCompact",
        run: (i) => (seen.push(["pre", i.trigger, i.customInstructions]), refuse ? { block: "not now" } : { context: "Keep the TODO list." }),
      },
      { event: "SessionStart", run: (i) => (i.source === "compact" ? { context: "Branch: main." } : undefined) },
      { event: "PostCompact", run: (i) => (seen.push(["post", i.trigger, i.summary]), { context: "ignored" }) },
    ];
    const f = scripted((req) => (isSummaryRequest(req) ? summary("SUMMARY") : say("ok")));
    const agent = new Agent({ provider: f.provider, tools: [big], hooks });
    await agent.run("first task");
    await assert.rejects(agent.compact({ instructions: "focus" }), /refused to compact: not now/);
    assert.equal(agent.log.filter((e) => e.type === "compaction").length, 0);
    refuse = false;
    await agent.compact();
    assert.deepEqual(seen, [
      ["pre", "manual", "focus"],
      ["pre", "manual", undefined],
      ["post", "manual", "## Goal\nSUMMARY\n## Progress\n### Done\n- read\n## Next Steps\n- go on"],
    ]);
    assert.match(lastText(f.requests.at(-1).messages.at(-1)), /PreCompact hooks:\nKeep the TODO list\./);
    await agent.run("go on");
    const sent = JSON.stringify(f.requests.at(-1).messages);
    assert.match(sent, /Branch: main\./);
    assert.ok(!sent.includes("Keep the TODO list") && !sent.includes("ignored"), "hook instructions and PostCompact output stay out");
  });

  test("skill bodies loaded before the cut come back in the new epoch", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pure-compact-skill-"));
    fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: deploy\ndescription: Ship it.\n---\nDEPLOY-STEPS\n");
    const skills = [{ name: "deploy", description: "Ship it.", dir }];
    const f = fake((req, n) => {
      if (n === 1) return call("s1", "skill", { name: "deploy" });
      if (n === 2) return call("t1", "big");
      if (n === 3) return say("done");
      if (isSummaryRequest(req)) return summary("SUMMARY");
      return say("ok");
    });
    const agent = new Agent({ provider: f.provider, tools: [big], skills, compaction: { keepTokens: 50 } });
    await agent.run("deploy it");
    await agent.run("and again");
    await agent.compact();
    assert.match(lastText(agent.history[0]), /The skill deploy, as loaded earlier:\n\n[\s\S]*DEPLOY-STEPS/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a skill body cut to fit says so, and skills past the budget are named", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pure-compact-skills-"));
    // Six skills of about 7,500 tokens each: five fill the 25,000-token budget at 5,000 each, the oldest is left out.
    const skills = [1, 2, 3, 4, 5, 6].map((i) => {
      const dir = path.join(root, `s${i}`);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: s${i}\ndescription: Skill ${i}.\n---\n${"step ".repeat(6000)}\n`);
      return { name: `s${i}`, description: `Skill ${i}.`, dir };
    });
    const f = fake((req, n) => {
      if (n <= 6) return call(`k${n}`, "skill", { name: `s${n}` });
      if (n === 7) return say("done");
      if (isSummaryRequest(req)) return summary("SUMMARY");
      return say("ok");
    });
    const agent = new Agent({ provider: f.provider, tools: [big], skills, compaction: { keepTokens: 50 } });
    await agent.run("load them all");
    await agent.run("and again");
    await agent.compact();
    const head = agent.history[0].content.map((b) => b.text);
    for (const i of [6, 5, 4, 3, 2])
      assert.ok(
        head.some((t) => t.includes(`The skill s${i}, as loaded earlier (its start; load it again for the rest):`)),
        `s${i} is cut and says so`,
      );
    assert.ok(head.some((t) => t.includes("Skills loaded earlier and not repeated here: s1.")));
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("a notice that came with a user message is not quoted as the user's words (#262)", async () => {
    const f = fake((req) => (isSummaryRequest(req) ? summary("SUMMARY") : say("detail ".repeat(60))));
    const agent = new Agent({ provider: f.provider, tools: [], compaction: { keepTokens: 50 } });
    await agent.run([noticeBlock("You already replied: on it", "reply"), { type: "text", text: "rename it too" }]);
    for (const n of ["one", "two", "three"]) await agent.run(n);
    await agent.compact();
    const quoted = agent.history[0].content.map((b) => b.text).find((t) => t.includes("The user's messages"));
    assert.match(quoted, /<user_message>\nrename it too\n<\/user_message>/);
    assert.doesNotMatch(quoted, /already replied/);
  });

  test("user messages past the quote budget are counted, not dropped without a word", async () => {
    const f = fake((req) => (isSummaryRequest(req) ? summary("SUMMARY") : say("ok")));
    const agent = new Agent({ provider: f.provider, tools: [], compaction: { keepTokens: 50 } });
    for (const n of ["one", "two", "three", "four"]) await agent.run(`task ${n}: ${"detail ".repeat(60)}`);
    await agent.compact();
    const quoted = agent.history[0].content.map((b) => b.text).find((t) => t.includes("The user's messages"));
    assert.match(quoted, /<user_message>\ntask four: [\s\S]*\n\[cut\]\n<\/user_message>/);
    assert.match(quoted, /<\/user_message>\n\n\[3 older messages not quoted: past the 50-token limit for quotes\]\n<\/notice>$/);
  });

  test("PreCompact hook instructions over 10,000 characters are cut with a marker", async () => {
    const hooks = [
      { event: "PreCompact", run: () => ({ context: `A${"a".repeat(6000)}` }) },
      { event: "PreCompact", run: () => ({ context: `B${"b".repeat(6000)}` }) },
    ];
    const f = scripted((req) => (isSummaryRequest(req) ? summary("SUMMARY") : say("ok")));
    const agent = new Agent({ provider: f.provider, tools: [big], hooks });
    await agent.run("first task");
    await agent.compact();
    const asked = lastText(f.requests.findLast(isSummaryRequest).messages.at(-1));
    assert.match(asked, /PreCompact hooks:\nAa+\n\nBb+\n\[hook instructions cut at 10,000 characters\]/);
  });
});

describe("tool call IDs across compaction", () => {
  const results = (agent) => agent.log.filter((e) => e.type === "tool_result");
  const model = (message) => ({ type: "model_response", message });
  const result = (id, output) => ({ type: "tool_result", id, name: "big", output, isError: false });
  const runAcrossCompaction = async (agent) => {
    await agent.run("first");
    await agent.compact();
    await agent.run("next");
  };

  for (const Provider of [ChatProvider, ResponsesProvider]) {
    for (const keepTokens of [50, 250, 1]) {
      test(`${Provider.name} keeps calls and outputs paired with keepTokens=${keepTokens} (#145)`, async (t) => {
        const full = keepTokens === 1;
        const firstTurns = full ? 3 : 2;
        const stub = await stubServer((_, n) => {
          const text = n === firstTurns + 1 ? summary("SUMMARY").content[0].text : "done";
          const useTool = n <= 2 || n === firstTurns + 2;
          const fn = { name: "big", arguments: "{}" };
          if (Provider === ChatProvider) {
            const delta = useTool ? { tool_calls: [{ index: 0, function: fn }] } : { content: text };
            return { sse: [{ choices: [{ delta, finish_reason: useTool ? "tool_calls" : "stop" }] }] };
          }
          const event = useTool
            ? { type: "response.output_item.done", item: { type: "function_call", ...fn } }
            : { type: "response.output_text.delta", delta: text };
          return { sse: [event, { type: "response.completed" }] };
        });
        t.after(() => stub.close());
        const provider = new Provider({ baseURL: stub.url, maxRetries: 0 });
        let count = 0;
        const tools = [{ ...big, run: async () => (++count === 1 ? "x".repeat(4000) : String(count)) }];
        const options = { provider, tools, maxTurns: firstTurns, compaction: { keepTokens } };
        const live = new Agent(options);
        await runAcrossCompaction(live);
        const { body } = stub.requests.at(-1);
        const ids = body.messages
          ? body.messages.flatMap((m) => m.tool_calls?.map((c) => c.id) ?? [])
          : body.input.filter((i) => i.type === "function_call").map((i) => i.call_id);
        const outputs = body.messages
          ? body.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id)
          : body.input.filter((i) => i.type === "function_call_output").map((i) => i.call_id);
        const next = full ? "call_4_0" : "call_3_0";
        assert.deepEqual(ids, full ? [next] : ["call_2_0", next]);
        assert.deepEqual(outputs, ids);
        assert.ok(stub.requests.every((r) => !Object.hasOwn(r.body, "turn")));
        assert.deepEqual(
          results(live).map((e) => e.id),
          ["call_1_0", "call_2_0", next],
        );
        const replay = new Agent({ ...options, replay: { log: live.log } });
        await runAcrossCompaction(replay);
        assert.deepEqual(replay.log, live.log);
        assert.deepEqual(replay.history, live.history);
        assert.equal(count, 3);
      });
    }
  }

  test("resuming and forking after compaction preserve the call ordinal (#145)", async () => {
    const f = fake((req) => (isSummaryRequest(req) ? summary("SUMMARY") : call(`call_${req.turn}_0`, "big")));
    const options = { provider: f.provider, tools: [big], maxTurns: 1, compaction: { keepTokens: 1 } };
    const live = new Agent(options);
    await live.run("first");
    await live.run("second");
    await live.compact();
    const fork = live.fork();
    assert.deepEqual(fork.history, []);
    for (const agent of [new Agent({ ...options, log: live.log }), fork, live.fork({ log: live.log })]) {
      await agent.run("next");
      assert.equal(results(agent).at(-1).id, "call_3_0");
    }
    const log = [model(call("call_9_0", "big")), result("call_9_0", "x".repeat(4000)), model(say("done"))];
    const resumed = new Agent({ ...options, log });
    await resumed.compact();
    await resumed.run("continue");
    assert.equal(results(resumed).at(-1).id, "call_10_0");
  });

  test("a resumed turn beyond MAX_SAFE_INTEGER fails before sampling (#145)", async () => {
    const id = "call_9007199254740991_0";
    const log = [model(call(id, "big")), result(id, "ok")];
    const { provider, requests } = fake(() => say("done"));
    const agent = new Agent({ log, provider, tools: [big] });
    await assert.rejects(agent.run("next"), new RangeError("Tool call turn counter exceeded MAX_SAFE_INTEGER"));
    assert.equal(requests.length, 0);
  });

  test("a pre-fix log replays distinct results and hooks for call_2_0 across epochs (#145)", async () => {
    let turn = 0;
    const { provider } = fake((req) => {
      if (isSummaryRequest(req)) return summary("SUMMARY");
      if (++turn > 3) return say("done");
      return call(turn === 1 ? "call_1_0" : "call_2_0", "big", { turn });
    });
    const hooks = [
      { event: "PreToolUse", run: ({ call }) => ({ context: `before ${call.input.turn}` }) },
      { event: "PostToolUse", run: ({ call }) => ({ context: `after ${call.input.turn}` }) },
    ];
    const tools = [{ ...big, run: async ({ turn }) => (turn === 1 ? "x".repeat(4000) : String(turn)) }];
    const options = { provider, tools, maxTurns: 2, compaction: { keepTokens: 50 } };
    const live = new Agent({ ...options, hooks });
    await runAcrossCompaction(live);
    const replay = new Agent({ ...options, replay: { log: live.log } });
    await runAcrossCompaction(replay);
    assert.deepEqual(
      results(replay)
        .slice(1)
        .map((e) => e.output),
      ["2", "3"],
    );
    assert.deepEqual(replay.log, live.log);
  });

  test("repeated IDs replay parallel reads by turn and ID despite reverse completion (#145)", async () => {
    const a = "call_2_0";
    const b = "call_2_1";
    const pair = model(reply([...call(a, "big").content, ...call(b, "big").content], "tool_use"));
    const log = [pair, result(b, "b1"), result(a, "a1"), pair, result(b, "b2"), result(a, "a2"), model(say("done"))];
    const replay = new Agent({ tools: [big], replay: { log } });
    await replay.run("read");
    assert.deepEqual(results(replay), [result(a, "a1"), result(b, "b1"), result(a, "a2"), result(b, "b2")]);
  });

  test("a blocked call cannot change the next turn's hooks or result, even when re-executing (#145)", async () => {
    const id = "call_2_0";
    const { provider } = fake((_, n) => (n <= 2 ? call(id, "big", { n }) : say("done")));
    const hooks = [
      { event: "PreToolUse", run: ({ call }) => (call.input.n === 1 ? { block: "first" } : { input: { n: 3 } }) },
      { event: "PostToolUseFailure", run: () => ({ context: "blocked" }) },
      { event: "PostToolUse", run: () => ({ context: "ran" }) },
    ];
    const live = new Agent({ provider, hooks, tools: [{ ...big, run: async ({ n }) => String(n) }] });
    await live.run("go");
    assert.deepEqual(
      results(live).map((e) => e.output),
      ["Blocked by a hook: first", "3"],
    );
    for (const tools of ["replay", "execute"]) {
      const log = live.log;
      const replay = new Agent({ provider, tools: [{ ...big, run: async ({ n }) => `executed ${n}` }], replay: { log, tools } });
      log.find((e) => e.type === "model_response").message.content[0].name = "edited";
      log.find((e) => e.type === "hook").block = "edited";
      log.find((e) => e.type === "tool_result" && !e.isError).output = "edited";
      await replay.run("go");
      const expected = live.log;
      if (tools === "execute") expected.find((e) => e.type === "tool_result" && !e.isError).output = "executed 3";
      assert.deepEqual(replay.log, expected);
    }
  });

  test("an invalid call consumes its own result before another call with the same ID (#145)", async () => {
    const id = "call_2_0";
    const message = reply([...call(id, "missing").content, ...call(id, "big").content], "tool_use");
    const log = [model(message), { ...result(id, "unknown"), name: "missing", isError: true }, result(id, "valid"), model(say("done"))];
    const replay = new Agent({ tools: [big], replay: { log } });
    await replay.run("go");
    assert.deepEqual(
      results(replay).map((e) => e.output),
      ["Unknown tool: missing", "valid"],
    );
  });

  for (const [name, error] of [
    ["read", /^Invalid input:/],
    ["missing", /^Unknown tool: missing/],
    ["structured_output", /^Call structured_output on its own/],
  ]) {
    test(`an approved read and a rejected ${name} sharing an ID replay in result order (#145)`, async () => {
      const message = reply([...call("x", "read", { path: "A" }).content, ...call("x", name).content], "tool_use");
      const { provider } = fake(() => message);
      let runs = 0;
      const read = {
        ...big,
        name: "read",
        inputSchema: { type: "object", required: ["path"] },
        run: async ({ path }) => {
          runs++;
          return `read:${path}`;
        },
      };
      const options = { provider, tools: [read], maxTurns: 1, output: { schema: { type: "object" } } };
      const live = new Agent(options);
      await live.run("go");
      const log = sameIds(live.log);
      const [failure, success] = log.filter((e) => e.type === "tool_result");
      assert.match(failure.output, error);
      assert.equal(success.output, "read:A");
      const replay = new Agent({ ...options, replay: { log } });
      await replay.run("go");
      assert.deepEqual(replay.log, log);
      assert.equal(runs, 1);
    });
  }

  test("a missing tool cannot consume a recorded write with the same ID in a partial replay (#145)", async () => {
    const message = reply([...call("x", "write", { path: "A" }).content, ...call("x", "other", { path: "B" }).content], "tool_use");
    const { provider } = fake(() => message);
    const runs = [];
    const write = { ...big, name: "write", permission: "write", run: async ({ path }) => (runs.push(path), `saved ${path}`) };
    const other = { ...write, name: "other", run: async () => "saved B" };
    const live = new Agent({ provider, tools: [write, other], maxTurns: 1, canUseTool: () => true });
    await live.run("go");
    const log = sameIds(live.log);
    log.length = log.findIndex((e) => e.type === "tool_result") + 1;
    const approvals = [];
    const replay = new Agent({ tools: [write], replay: { log }, maxTurns: 1, canUseTool: ({ input }) => (approvals.push(input.path), true) });
    await replay.run("go");
    assert.deepEqual(runs, ["A"]);
    assert.deepEqual(approvals, []);
    assert.deepEqual(results(replay), [
      { type: "tool_result", id: "x", name: "other", output: "Unknown tool: other", isError: true },
      { type: "tool_result", id: "x", name: "write", output: "saved A", isError: false },
    ]);
  });

  test("parallel reads sharing an ID replay by tool name despite reverse completion (#145)", async () => {
    const message = reply([...call("x", "r").content, ...call("x", "s").content], "tool_use");
    const { provider } = fake(() => message);
    const tools = [
      {
        ...big,
        name: "r",
        run: async () => {
          await new Promise(setImmediate);
          return "r:slow";
        },
      },
      { ...big, name: "s", run: async () => "s:fast" },
    ];
    const live = new Agent({ provider, tools, maxTurns: 1 });
    await live.run("read");
    const log = sameIds(live.log);
    const [fast, slow] = log.filter((e) => e.type === "tool_result");
    assert.equal(fast.output, "s:fast");
    assert.equal(slow.output, "r:slow");
    const replay = new Agent({ tools, replay: { log }, maxTurns: 1 });
    await replay.run("read");
    assert.deepEqual(results(replay), [slow, fast]);
  });

  test("a partial replay cannot authorize a second write with the same ID (#145)", async () => {
    const message = reply([...call("x", "big", { path: "A" }).content, ...call("x", "big", { path: "B" }).content], "tool_use");
    const log = [model(message), result("x", "saved")];
    const writes = [];
    const tools = [{ ...big, permission: "write", run: async ({ path }) => (writes.push(path), "written") }];
    const agent = new Agent({ tools, replay: { log }, maxTurns: 1, canUseTool: ({ input }) => ({ deny: `denied ${input.path}` }) });
    await agent.run("go");
    assert.deepEqual(writes, []);
    assert.deepEqual(
      results(agent).map((e) => e.output),
      ["saved", "denied B"],
    );
  });

  test("a live call following partial replay needs fresh approval and ignores recorded hooks (#145)", async () => {
    const id = "call_2_0";
    const log = [model(call(id, "big")), { type: "hook", event: "PreToolUse", id, name: "rewrite", input: { n: 1 } }, result(id, "old")];
    const { provider } = fake((_, n) => (n === 1 ? call(id, "big", { n: 2 }) : say("done")));
    const tools = [{ ...big, permission: "write", run: async ({ n }) => String(n) }];
    const agent = new Agent({ provider, tools, replay: { log }, canUseTool: () => true });
    await agent.run("go");
    assert.deepEqual(
      results(agent).map((e) => e.output),
      ["old", "2"],
    );
    assert.equal(agent.log.filter((e) => e.type === "approval").length, 1);
  });
});

describe("replay and the output clamp", () => {
  test("replay keeps each tool call with its result across compactions without approvals (#151)", async () => {
    const { provider } = fake((req, turn) => (isSummaryRequest(req) ? summary("SUMMARY") : call(`t${turn}`, "write")));
    const tools = [{ ...big, name: "write", permission: "write" }];
    const options = { provider, tools, canUseTool: () => true, maxTurns: 2, compaction: { keepTokens: 50 } };
    const live = new Agent(options);
    await live.run("first");
    assert.equal((await live.compact()).firstKept, 4);
    const firstLog = fromJSONL(toJSONL(live.log));
    const resumed = new Agent({ ...options, log: firstLog });
    assert.deepEqual(resumed.history, live.history);
    await live.run("second");
    const second = await live.compact();

    const log = fromJSONL(toJSONL(live.log));
    const replay = new Agent({ ...options, replay: { log } });
    await replay.run("first");
    const first = await replay.compact();
    assert.deepEqual(first, replay.log.at(-1));
    assert.equal(first.firstKept, 3);
    assert.equal(replay.log[first.firstKept].type, "model_response");
    assert.equal(replay.log[4].type, "tool_result");
    assert.equal(replay.history[1].role, "assistant");
    assert.deepEqual(replay.history, resumed.history);
    await replay.run("second");
    const next = await replay.compact();
    assert.deepEqual(replay.log[next.firstKept], log[second.firstKept]);
    assert.deepEqual(replay.history, live.history);
    assert.deepEqual(replay.history, new Agent({ ...options, log }).history);
  });

  test("replay keeps the user prompt after an omitted notice (#151)", async () => {
    const { provider } = fake((req, turn) => (isSummaryRequest(req) ? summary("SUMMARY") : say(turn === 1 ? "x".repeat(4000) : "ok")));
    const options = { provider, tools: [], compaction: { keepTokens: 50 } };
    const live = new Agent(options);
    live.notice("extra context", "headless");
    await live.run("first");
    await live.run("keep this");
    const original = await live.compact();
    const replay = new Agent({ ...options, replay: { log: live.log } });
    await replay.run("first");
    await replay.run("keep this");
    const cut = await replay.compact();
    assert.equal(cut.firstKept, original.firstKept - 1);
    assert.equal(replay.log[cut.firstKept].type, "user");
    assert.deepEqual(replay.history, live.history);
  });

  test("replay rebases a user cut at index zero past an existing notice (#151)", async () => {
    const { provider } = fake(() => say("ok"));
    const prompt = { type: "user", content: "keep" };
    const log = [prompt, { type: "compaction", ok: true, firstKept: 0, content: [], skills: "" }];
    const replay = new Agent({ provider, tools: [], log: [{ type: "notice", content: "prefix" }, prompt], replay: { log } });
    assert.equal((await replay.compact()).firstKept, 1);
    assert.equal(log[1].firstKept, 0);
  });

  test("replay fixes the cut and summary at construction even if the caller edits the log (#151)", async () => {
    const { provider } = fake(() => say("ok"));
    const prompt = { type: "user", content: "keep" };
    const record = { type: "compaction", ok: true, firstKept: 1, content: [{ type: "text", text: "summary" }], skills: "" };
    const log = [{ type: "notice", content: "omitted" }, prompt, record];
    const replay = new Agent({ provider, tools: [], log: [prompt], replay: { log } });
    log.shift();
    record.content[0].text = "edited";
    const cut = await replay.compact();
    assert.equal(cut.firstKept, 0);
    assert.equal(cut.content[0].text, "summary");
  });

  test("editing the returned replay compaction does not change the log or history (#151)", async () => {
    const { provider } = fake(() => say("ok"));
    const prompt = { type: "user", content: "keep" };
    const log = [prompt, { type: "compaction", ok: true, firstKept: 0, content: [], skills: "" }];
    const replay = new Agent({ provider, tools: [], log: [prompt], replay: { log } });
    const cut = await replay.compact();
    cut.firstKept = 1;
    cut.content.push({ type: "text", text: "edited" });
    assert.deepEqual(replay.log, log);
    assert.deepEqual(fold(replay.log), replay.history);
  });

  test("an invalid replay cut neither emits nor consumes its compaction group (#151)", async () => {
    const { provider } = fake(() => say("ok"));
    const log = [
      { type: "hook", event: "PreCompact", id: "compact:0", context: "focus" },
      { type: "compaction", ok: true, firstKept: 999, content: [], skills: "" },
      { type: "instructions", reason: "compact", files: [], skipped: [] },
      { type: "hook", event: "SessionStart", id: "compact:0", context: "start" },
    ];
    const replay = new Agent({ provider, tools: [], replay: { log } });
    const events = [];
    await assert.rejects(replay.run("go", { onEvent: (env) => events.push(env.event) }), /firstKept.*999/);
    assert.deepEqual(events, []);
    assert.deepEqual(replay.log, []);
    await assert.rejects(replay.compact(), /firstKept.*999/);
  });

  test("replay preserves a failed compaction without a cut (#151)", async () => {
    const { provider } = fake(() => say("ok"));
    const live = new Agent({ provider, tools: [] });
    await assert.rejects(live.compact(), /nothing earlier to summarize/);
    const replay = new Agent({ provider, tools: [], replay: { log: live.log } });
    await assert.rejects(replay.compact(), /nothing earlier to summarize/);
    assert.deepEqual(replay.log, live.log);
  });

  test("replay rejects a missing, invalid or not yet replayed cut instead of logging it (#151)", async () => {
    const { provider } = fake(() => say("ok"));
    for (const firstKept of [3, 1, 2]) {
      const log = [
        { type: "compaction", ok: true, firstKept, content: [], skills: "" },
        { type: "notice", content: "not a cut" },
        { type: "user", content: "later" },
      ];
      const replay = new Agent({ provider, tools: [], replay: { log } });
      await assert.rejects(replay.compact(), /replay.*compaction.*firstKept/i);
      assert.deepEqual(replay.log, []);
    }
  });

  test("a replay applies recorded compactions without calling the model", async () => {
    const f = scripted((req, n) => {
      if (n === 4) throw overflow();
      if (isSummaryRequest(req)) return summary("SUMMARY");
      return say(`answer ${n}`);
    });
    const agent = new Agent({ provider: f.provider, tools: [big] });
    await agent.run("first task");
    await agent.run("second task");
    await agent.compact();
    await agent.run("third task");

    const none = {
      name: "none",
      sample() {
        throw new ToolError("no model in a replay");
      },
    };
    const replay = new Agent({ provider: none, tools: [big], replay: { log: agent.log } });
    await replay.run("first task");
    await replay.run("second task");
    await replay.compact();
    await replay.run("third task");
    assert.deepEqual(replay.history, agent.history);
    assert.deepEqual(
      replay.log.filter((e) => e.type === "compaction").map((e) => e.trigger),
      ["overflow", "manual"],
    );
  });

  test("the output floor never raises maxTokens (#136)", () => {
    assert.equal(outputCap(64, 40_000, 100), 64);
    assert.equal(outputCap(0, 40_000, 100), 0);
    assert.equal(outputCap(64_000, 40_000, 39_000), 1_024);
  });

  test("the error margin is taken on the estimated part only", () => {
    // 170,000 of a 200,000 window: estimated whole, the margin leaves 4,500; reported but for 1,000, the reserve less 4,096.
    assert.equal(outputCap(64_000, 200_000, 170_000), 4_500);
    assert.equal(outputCap(64_000, 200_000, 170_000, 1_000), 25_904);
    assert.equal(outputCap(64_000, 200_000, 170_000, 100_000), 15_000);
  });

  test("a known window preserves a small request limit (#136)", async () => {
    const f = fake(() => say("done"));
    await new Agent({ provider: f.provider, tools: [], maxTokens: 64, compaction: { contextWindow: 40_000 } }).run("go");
    assert.equal(f.requests[0].maxTokens, 64);
  });

  test("with a known window, the output cap leaves room for the input", async () => {
    const f = fake((_req, n) => (n === 1 ? call("t1", "big") : say("done")));
    const agent = new Agent({ provider: f.provider, tools: [big], maxTokens: 64_000, compaction: { contextWindow: 8_000 } });
    await agent.run("go");
    assert.ok(f.requests[0].maxTokens < 4_000 && f.requests[0].maxTokens > 2_000, String(f.requests[0].maxTokens));
    assert.ok(f.requests[1].maxTokens < f.requests[0].maxTokens, "less room after a big result");
    const free = fake(() => say("done"));
    await new Agent({ provider: free.provider, tools: [], maxTokens: 64_000 }).run("go");
    assert.equal(free.requests[0].maxTokens, 64_000, "unknown window: no clamp");
  });
});

describe("automatic compaction", () => {
  /** A reply that reports `input` tokens of input, as an API would. */
  const sized = (input, r) => ({ ...r, usage: { ...usage, input_tokens: input } });
  const small = { ...big, name: "small", run: async () => "a short result" };

  test("contextUsage(): an estimate before the first response, then the reported size plus what came after", async () => {
    const f = fake((_req, n) => (n === 1 ? sized(3_000, call("t1", "big")) : sized(4_200, say("done"))));
    const agent = new Agent({ provider: f.provider, tools: [big], compaction: { contextWindow: 100_000 } });
    const before = agent.contextUsage();
    assert.equal(before.estimated, true);
    assert.deepEqual([before.window, before.threshold], [100_000, 100_000 - 16_384]);
    await agent.run("go");
    const after = agent.contextUsage();
    assert.equal(after.estimated, false);
    assert.ok(after.tokens >= 4_200 && after.tokens < 4_300, String(after.tokens));
    assert.equal(new Agent({ provider: f.provider }).contextUsage().window, undefined);
  });

  test("the output cap counts the reported size, as contextUsage() does", async () => {
    // An estimate of these few messages would leave the full 64,000; the reported 150,000 leaves about 45,900.
    let room = 0;
    const f = fake((_req, n) => {
      if (n === 2) room = 200_000 - agent.contextUsage().tokens - 4_096;
      return n === 1 ? sized(150_000, call("t1", "small")) : sized(160_000, say("done"));
    });
    const agent = new Agent({ provider: f.provider, tools: [small], compaction: { contextWindow: 200_000 } });
    await agent.run("go");
    assert.equal(f.requests[1].maxTokens, room);
    assert.ok(room > 45_000 && room < 46_000, String(room));
    // A side question is sent as the next turn would be: the reported 160,000 plus the question.
    await agent.aside("a side question");
    const next = 200_000 - agent.contextUsage().tokens - 4_096;
    assert.ok(f.requests[2].maxTokens < next && f.requests[2].maxTokens > next - 50, `${f.requests[2].maxTokens} vs ${next}`);
  });

  test("past the threshold, the conversation is compacted before the request, and it lands below it", async () => {
    let i = 0;
    const f = fake((req) => {
      if (isSummaryRequest(req)) return summary("SUMMARY");
      i++;
      if (i === 1) return sized(100, call("t1", "big"));
      if (i === 2) return sized(30_000, call("t2", "small"));
      return say("done");
    });
    const events = [];
    const agent = new Agent({ provider: f.provider, tools: [big, small], compaction: { contextWindow: 40_000, keepTokens: 200 } });
    const r = await agent.run("go", { onEvent: (e) => events.push(e.event.type) });
    assert.equal(r.result, "done");
    const rec = agent.log.find((e) => e.type === "compaction");
    assert.equal(rec.trigger, "auto");
    assert.ok(events.indexOf("compaction_start") < events.lastIndexOf("model_response"));
    assert.ok(agent.contextUsage().tokens < agent.contextUsage().threshold);
    const off = fake((_req, n) => (n === 1 ? sized(100, call("t1", "big")) : n === 2 ? sized(30_000, call("t2", "small")) : say("done")));
    await new Agent({ provider: off.provider, tools: [big, small], compaction: { contextWindow: 40_000, auto: false } }).run("go");
    assert.equal(off.requests.length, 3, "auto: false never compacts before a request");
  });

  test("three failures in a row stop it (the run goes on); a manual compaction that works starts it again", async () => {
    let fail = true;
    const f = fake((req, n) => {
      if (isSummaryRequest(req)) return fail ? say("") : summary("SUMMARY");
      return n < 12 ? sized(30_000, call(`t${n}`, "big")) : say("done");
    });
    const events = [];
    const agent = new Agent({ provider: f.provider, tools: [small, big], compaction: { contextWindow: 40_000, keepTokens: 200 } });
    const r = await agent.run("go", { onEvent: (e) => events.push(e.event) });
    assert.equal(r.result, "done");
    const failed = agent.log.filter((e) => e.type === "compaction" && !e.ok);
    assert.equal(failed.length, 3);
    assert.deepEqual(
      events.filter((e) => e.type === "compaction_paused").map((e) => e.reason),
      ["breaker"],
    );
    fail = false;
    await agent.compact();
    const auto = f.requests.length;
    await agent.run("more");
    assert.ok(f.requests.length > auto);
  });

  test("compactions that keep coming within three turns of each other stop for the rest of the run", async () => {
    let turns = 0;
    const f = fake((req) => {
      if (isSummaryRequest(req)) return summary("SUMMARY");
      turns++;
      return turns < 12 ? sized(30_000, call(`t${turns}`, "big")) : say("done");
    });
    const events = [];
    const agent = new Agent({ provider: f.provider, tools: [big], compaction: { contextWindow: 40_000, keepTokens: 200 } });
    await agent.run("go", { onEvent: (e) => events.push(e.event) });
    assert.equal(agent.log.filter((e) => e.type === "compaction" && e.ok).length, 4);
    assert.deepEqual(
      events.filter((e) => e.type === "compaction_paused").map((e) => e.reason),
      ["refill"],
    );
  });

  test("reset() clears cached context usage so a tiny post-reset prompt keeps its output cap", async () => {
    const f = fake(() => say("ok"));
    const agent = new Agent({ provider: f.provider, tools: [], system: "s", compaction: { contextWindow: 100_000, auto: false } });
    await agent.run("x".repeat(400_000));
    assert.equal(f.requests[0].maxTokens, 1_024);
    agent.reset();
    await agent.run("hi");
    assert.equal(f.requests[1].maxTokens, 64_000);
  });

  test("reset() clears cached context usage so a tiny post-reset prompt does not trigger auto-compaction", async () => {
    const f = fake(() => say("ok"));
    const agent = new Agent({
      provider: f.provider,
      tools: [],
      system: "s",
      log: [{ type: "user", content: "x".repeat(120_000) }],
      compaction: { contextWindow: 40_000 },
    });
    assert.ok(agent.contextUsage().tokens > agent.contextUsage().threshold);
    agent.reset();
    await agent.run("hi");
    assert.equal(agent.log.filter((e) => e.type === "compaction").length, 0);
  });

  test("reset() clears the automatic compaction failure breaker for the next conversation", async () => {
    let fail = true;
    let turn = 0;
    const f = fake((req) => {
      if (isSummaryRequest(req)) return fail ? say("") : summary("SUMMARY");
      turn++;
      if (fail) return turn < 4 ? sized(30_000, call(`t${turn}`, "big")) : say("done");
      if (turn === 1) return sized(100, call("n1", "big"));
      if (turn === 2) return sized(30_000, call("n2", "small"));
      return say("done");
    });
    const agent = new Agent({ provider: f.provider, tools: [small, big], compaction: { contextWindow: 40_000, keepTokens: 200 } });
    await agent.run("go");
    assert.equal(agent.log.filter((e) => e.type === "compaction" && !e.ok).length, 3);
    agent.reset();
    fail = false;
    turn = 0;
    await agent.run("fresh");
    assert.equal(agent.log.filter((e) => e.type === "compaction" && e.ok && e.trigger === "auto").length, 1);
  });

  test("reset() clears rapid auto-compaction history so the next conversation is not paused on its first compaction", async () => {
    let phase = 1;
    let turn = 0;
    const f = fake((req) => {
      if (isSummaryRequest(req)) return summary("SUMMARY");
      turn++;
      if (phase === 1) {
        if (turn === 1) return sized(100, call("t1", "big"));
        if (turn <= 4) return sized(30_000, call(`t${turn}`, "big"));
        return say("done");
      }
      if (turn === 1) return sized(100, call("n1", "big"));
      if (turn === 2) return sized(30_000, call("n2", "small"));
      return say("done");
    });
    const agent = new Agent({ provider: f.provider, tools: [big, small], compaction: { contextWindow: 40_000, keepTokens: 200 } });
    const firstEvents = [];
    await agent.run("go", { onEvent: (e) => firstEvents.push(e.event) });
    assert.equal(agent.log.filter((e) => e.type === "compaction" && e.ok).length, 3);
    assert.equal(firstEvents.filter((e) => e.type === "compaction_paused").length, 0);
    agent.reset();
    phase = 2;
    turn = 0;
    const nextEvents = [];
    await agent.run("fresh", { onEvent: (e) => nextEvents.push(e.event) });
    assert.equal(agent.log.filter((e) => e.type === "compaction" && e.ok).length, 1);
    assert.equal(nextEvents.filter((e) => e.type === "compaction_paused").length, 0);
  });
});

describe("thinking across a compaction", () => {
  const think = (n) => ({ type: "thinking", thinking: `thought ${n}`, signature: `sig${n}` });
  const thinkingIn = (messages) =>
    messages.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === "thinking" || b.type === "redacted_thinking") : []));

  test("the kept part loses its thinking; what follows the compaction keeps it; the log is untouched", () => {
    const log = [
      { type: "user", content: "old" },
      { type: "model_response", message: reply([think(0), { type: "text", text: "old answer" }]) },
      { type: "user", content: "kept prompt" },
      {
        type: "model_response",
        message: reply([think(1), { type: "redacted_thinking", data: "opaque" }, { type: "tool_use", id: "u1", name: "big", input: {} }], "tool_use"),
      },
      { type: "tool_result", id: "u1", name: "big", output: "out", isError: false },
      { type: "model_response", message: reply([think(2)]) },
      { type: "compaction", ok: true, firstKept: 2, content: [{ type: "text", text: "SUMMARY" }], skills: "" },
      { type: "user", content: "next" },
      { type: "model_response", message: reply([think(3), { type: "text", text: "after" }]) },
    ];
    const before = structuredClone(log);
    assert.deepEqual(fold(log), [
      {
        role: "user",
        content: [
          { type: "text", text: "SUMMARY" },
          { type: "text", text: "kept prompt" },
        ],
      },
      { role: "assistant", content: [{ type: "tool_use", id: "u1", name: "big", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "u1", content: "out" }] },
      { role: "assistant", content: [{ type: "text", text: "(no output)" }] },
      { role: "user", content: "next" },
      { role: "assistant", content: [think(3), { type: "text", text: "after" }] },
    ]);
    assert.deepEqual(log, before);
  });

  test("after compact(), the next request carries only the thinking written since", async () => {
    let n = 0;
    const { provider, requests } = fake((req) => {
      if (isSummaryRequest(req)) return summary("SUMMARY");
      n++;
      // Per task: two tool calls, then an answer; each turn thinks first.
      if (n % 3) return reply([think(n), { type: "tool_use", id: `t${n}`, name: "big", input: {} }], "tool_use");
      return reply([think(n), { type: "text", text: `done ${n}` }]);
    });
    const agent = new Agent({ provider, tools: [big], compaction: { keepTokens: 50 } });
    await agent.run("first task");
    const rec = await agent.compact();
    assert.ok(
      agent.log.slice(rec.firstKept, -1).some((e) => e.type === "model_response"),
      "the kept part has a model turn",
    );
    assert.deepEqual(thinkingIn(agent.history), []);
    await agent.run("second task");
    // The second task's turns 4 and 5 were sent back before the answer (6); none from before the compaction.
    assert.deepEqual(
      thinkingIn(requests.at(-1).messages).map((b) => b.signature),
      ["sig4", "sig5"],
    );
    assert.deepEqual(fold(agent.log), agent.history);
  });
});

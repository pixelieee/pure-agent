// A structured result: the structured_output tool, its checks and retries, and the schema subset it takes.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Agent, checkSchema, validate } from "@pure-agent/core";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";

const schema = {
  type: "object",
  properties: { answer: { type: "string" }, n: { type: "integer" } },
  required: ["answer"],
  additionalProperties: false,
};
const call = (id, input, name = "structured_output") => ({ stop_reason: "tool_use", content: [toolUse(id, name, input)] });
const look = { name: "look", description: "look", permission: "read", inputSchema: { type: "object" }, run: async () => "seen" };

describe("output schema", () => {
  test("continueWith keeps the conversation, the schema and the waiting notices; a fork answers in text", async () => {
    const client = fakeClient((n) => (n === 1 ? { content: [text("hi")] } : call("t1", { answer: "42" })));
    const first = new Agent({ client, tools: [look], output: { schema }, system: "s" });
    await first.run("one");
    first.notice("found by /review", "review");
    assert.ok(!first.fork().tools.some((t) => t.name === "structured_output"), "a plain fork has no schema");
    const next = first.continueWith({ model: "other" });
    const r = await next.run("two");
    assert.deepEqual(r.structured, { answer: "42" });
    const sent = client.requests.at(-1);
    assert.equal(sent.model, "other");
    assert.ok(sent.tools.some((t) => t.name === "structured_output"));
    assert.match(JSON.stringify(sent.messages), /<notice source=\\"review\\">\\nfound by \/review/);
    assert.match(JSON.stringify(sent.messages[0]), /"one"/, "the same conversation");
  });

  test("a valid structured_output call ends the run with the value", async () => {
    const client = fakeClient((n) => (n === 1 ? call("t1", { answer: "42", n: 1 }) : assert.fail("no second request")));
    const agent = new Agent({ client, tools: [look], output: { schema }, system: "s" });
    const r = await agent.run("go");
    assert.equal(r.stopReason, "end_turn");
    assert.deepEqual(r.structured, { answer: "42", n: 1 });
    assert.ok(client.requests[0].tools.some((t) => t.name === "structured_output" && t.input_schema.required[0] === "answer"));
  });

  test("an invalid call gets an error result the model can fix; after 2 retries the run stops", async () => {
    const fixes = fakeClient((n) => (n === 1 ? call("t1", { answer: 1 }) : call("t2", { answer: "ok" })));
    const agent = new Agent({ client: fixes, tools: [look], output: { schema }, system: "s" });
    assert.deepEqual((await agent.run("go")).structured, { answer: "ok" });
    assert.match(agent.log.find((e) => e.type === "tool_result").output, /input\.answer must be a string/);
    const never = fakeClient((n) => call(`t${n}`, { answer: "x", extra: true }));
    const stuck = new Agent({ client: never, tools: [look], output: { schema }, system: "s" });
    const r = await stuck.run("go");
    assert.equal(r.stopReason, "output_invalid");
    assert.equal(never.requests.length, 3);
    assert.equal(r.structured, undefined);
  });

  test("a turn that ends in text gets one reminder; a second one stops the run", async () => {
    const once = fakeClient((n) => (n === 1 ? { content: [text("here you go")] } : call("t1", { answer: "late" })));
    const agent = new Agent({ client: once, tools: [look], output: { schema }, system: "s" });
    assert.deepEqual((await agent.run("go")).structured, { answer: "late" });
    assert.match(JSON.stringify(once.requests[1].messages.at(-1)), /Return your answer by calling `structured_output`/);
    const twice = fakeClient(() => ({ content: [text("prose")] }));
    assert.equal((await new Agent({ client: twice, tools: [look], output: { schema }, system: "s" }).run("go")).stopReason, "output_invalid");
  });

  test("structured_output with other tools in one turn is refused; the others run", async () => {
    let n = 0;
    const client = fakeClient((i) =>
      i === 1
        ? { stop_reason: "tool_use", content: [toolUse("a", "look", {}), toolUse("b", "structured_output", { answer: "x" })] }
        : call("c", { answer: "y" }),
    );
    const agent = new Agent({ client, tools: [{ ...look, run: async () => (n++, "seen") }], output: { schema }, system: "s" });
    const r = await agent.run("go");
    assert.deepEqual(r.structured, { answer: "y" });
    assert.equal(n, 1);
    assert.match(agent.log.find((e) => e.type === "tool_result" && e.id === "b").output, /on its own/);
  });

  test("schemas: only keywords validate() checks; a fork answers in text", () => {
    assert.equal(checkSchema(schema), null);
    assert.match(checkSchema({ type: "object", properties: { a: { type: "string", pattern: "x" } } }), /"pattern", which is not supported/);
    assert.throws(() => new Agent({ output: { schema: { type: "array" } } }), /must be of type "object"/);
    assert.throws(() => new Agent({ output: { schema: { type: "object", oneOf: [] } } }), /oneOf/);
    assert.equal(validate({ anyOf: [{ type: "string" }, { type: "null" }] }, null), null);
    assert.match(validate({ type: "array", minItems: 2, items: { const: 1 } }, [1]), /at least 2/);
    assert.match(validate({ type: "array", items: { const: 1 } }, [1, 2]), /input\[1\] must be 1/);
    const fork = new Agent({ client: fakeClient(() => ({ content: [text("x")] })), output: { schema }, system: "s" }).fork();
    assert.ok(!fork.tools.some((t) => t.name === "structured_output"));
  });
});

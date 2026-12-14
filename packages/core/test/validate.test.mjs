// Schema checks shared by tool inputs and structured output.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent, checkSchema, validate } from "@pure-agent/core";
import { fakeClient, toolUse } from "../../../test/helpers.mjs";

test("nested object keywords apply without a type (#160)", () => {
  const p = { required: ["x"], properties: { x: { type: "string" } }, additionalProperties: false };
  const schema = { properties: { p } };
  assert.equal(validate(schema, { p: {} }), "input.p.x is required");
  assert.equal(validate(schema, { p: { x: 1 } }), "input.p.x must be a string");
  assert.equal(validate(schema, { p: { x: "ok", y: 1 } }), "input.p.y is not allowed");
  assert.equal(validate(schema, { p: { x: "ok" } }), null);
  const extras = { additionalProperties: { required: ["id"] } };
  assert.equal(validate(extras, { other: {} }), "input.other.id is required");
  assert.equal(validate(extras, { other: { id: 1 } }), null);
});

test("anyOf checks required names in untyped branches (#160)", () => {
  const schema = { anyOf: [{ required: ["x"] }, { required: ["y"] }] };
  assert.match(validate(schema, {}), /matches none.*input\.x is required/);
  assert.equal(validate(schema, { y: 1 }), null);
});

test("array bounds and item schemas apply without a type (#160)", () => {
  const schema = { minItems: 1, maxItems: 2, items: { required: ["x"] } };
  assert.match(validate(schema, []), /at least 1/);
  assert.match(validate(schema, [{}, {}, {}]), /at most 2/);
  assert.equal(validate(schema, [{ x: 1 }, {}]), "input[1].x is required");
  assert.equal(validate(schema, [{ x: 1 }]), null);
  assert.equal(validate(schema, [{ x: 1 }, { x: 2 }]), null);
});

test("keywords without a type ignore unrelated values but explicit types still apply (#160)", () => {
  assert.equal(validate({ required: ["a"] }, 42), null);
  assert.equal(validate({ minItems: 1 }, "x"), null);
  assert.equal(validate({ required: ["a"], additionalProperties: false }, [1]), null);
  assert.equal(validate({ minItems: 1, items: { type: "number" } }, {}), null);
  assert.equal(validate({ type: "object" }, []), "input must be an object");
  assert.equal(validate({ type: "array" }, {}), "input must be an array");
});

test("required and optional properties only read defined own values (#160)", () => {
  for (const key of ["constructor", "toString", "__proto__"]) {
    const required = { type: "object", required: [key] };
    const optional = { type: "object", properties: { [key]: { type: "string" } } };
    for (const value of [{}, { [key]: undefined }]) {
      assert.equal(validate(required, value), `input.${key} is required`);
      assert.equal(validate(optional, value), null);
    }
    assert.equal(validate(required, { [key]: 0 }), null);
    assert.equal(validate(optional, { [key]: 123 }), `input.${key} must be a string`);
    assert.equal(validate(optional, { [key]: "ok" }), null);
  }
});

test("const and enum ignore object key order but preserve array order and JSON kinds (#160)", () => {
  const expected = { a: [{ x: 1, y: 2 }, null], b: 0 };
  for (const schema of [{ const: expected }, { enum: [false, expected] }]) {
    assert.equal(validate(schema, { b: -0, a: [{ y: 2, x: 1 }, null] }), null);
    assert.match(validate(schema, { a: [null, { x: 1, y: 2 }], b: 0 }), /must be/);
    assert.match(validate(schema, { a: [{ x: 1, y: 2 }], b: 0 }), /must be/);
    assert.match(validate(schema, { a: [{ x: 1, z: 2 }, null], b: 0 }), /must be/);
  }
  assert.match(validate({ const: null }, {}), /must be null/);
  assert.match(validate({ enum: [{}] }, []), /must be one of/);
  assert.match(validate({ const: [] }, null), /must be/);
});

for (const [kind, open, close] of [
  ["arrays", "[", "]"],
  ["objects", '{"x":', "}"],
]) {
  test(`const and enum compare independently parsed ${kind} nested 4,000 levels deep (#160)`, () => {
    const parse = (leaf) => JSON.parse(open.repeat(4000) + leaf + close.repeat(4000));
    const expected = parse(1);
    for (const schema of [{ const: expected }, { enum: [expected] }]) {
      assert.equal(validate(schema, parse(1)), null);
      assert.match(validate(schema, parse(2)), /^input must be /);
    }
  });
}

test("only finite numbers satisfy number schemas and numeric bounds (#160)", () => {
  for (const value of [Infinity, -Infinity, NaN]) {
    for (const schema of [{ type: "number" }, { minimum: 0 }, { maximum: 1 }, {}]) {
      assert.match(validate(schema, value), /must be a number/);
    }
  }
  assert.equal(validate({ minimum: 0, maximum: 0 }, 0), null);
  assert.match(validate({ minimum: 0 }, -1), /must be >= 0/);
  assert.match(validate({ maximum: 0 }, 1), /must be <= 0/);
});

test("checkSchema rejects array property maps and invalid bounds (#160)", () => {
  assert.equal(checkSchema({ properties: [] }), "schema.properties must be an object");
  for (const key of ["minItems", "maxItems"]) {
    for (const value of [-1, 0.5, Infinity, -Infinity, NaN, "1"]) {
      assert.equal(checkSchema({ [key]: value }), `schema.${key} must be a non-negative integer`);
    }
  }
  for (const key of ["minimum", "maximum"]) {
    for (const value of [Infinity, -Infinity, NaN, "1"]) {
      assert.equal(checkSchema({ [key]: value }), `schema.${key} must be a finite number`);
    }
  }
  assert.equal(checkSchema({ minItems: 0, maxItems: 1, minimum: -0.5, maximum: 0.5 }), null);
});

test("structured output returns a nested validation error to the model before accepting a correction (#160)", async () => {
  const schema = { type: "object", properties: { p: { required: ["x"] } } };
  const client = fakeClient((n) => ({
    stop_reason: "tool_use",
    content: [toolUse(`t${n}`, "structured_output", n === 1 ? { p: {} } : { p: { x: 1 } })],
  }));
  const agent = new Agent({ client, tools: [], output: { schema }, system: "s" });
  const result = await agent.run("go");
  assert.equal(client.requests.length, 2);
  const error = client.requests[1].messages.at(-1).content[0];
  assert.equal(error.tool_use_id, "t1");
  assert.equal(error.is_error, true);
  assert.match(error.content, /input\.p\.x is required/);
  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(result.structured, { p: { x: 1 } });
});

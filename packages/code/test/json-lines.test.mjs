import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { describe, test } from "node:test";
import { readAhead, readLines } from "../dist/common/json-lines.js";

describe("readAhead()", () => {
  test("the end is known before the lines are taken, and they come in order", async () => {
    const { lines, ended } = readAhead(readLines(Readable.from([Buffer.from("a\nb"), Buffer.from("c\nd")])));
    await ended;
    const got = [];
    for await (const line of lines) got.push(line);
    assert.deepEqual(got, ["a", "bc", "d"]);
  });

  test("a line that comes while the next one is waited for", async () => {
    const source = new Readable({ read() {} });
    const { lines } = readAhead(readLines(source));
    const next = lines.next();
    source.push("a\n");
    assert.equal((await next).value, "a");
    source.push(null);
    assert.equal((await lines.next()).done, true);
  });
});

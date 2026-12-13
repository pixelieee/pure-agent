// The ask_user tool: its schema bounds and its result text.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { validate } from "@pure-agent/core";
import { parseLineAnswer } from "../dist/modes/interactive/lines.js";
import { askUserTool, formatAnswer } from "../dist/session/ask-user.js";

const q = (n = 2, extra = {}) => ({
  question: "Which?",
  header: "Pick",
  options: Array.from({ length: n }, (_, i) => ({ label: `o${i}` })),
  ...extra,
});

describe("ask_user", () => {
  test("the schema: 1-4 questions, 2-4 options, a header, no other keys", () => {
    const check = (input) => validate(askUserTool.inputSchema, input);
    assert.equal(check({ questions: [q()] }), null);
    assert.equal(check({ questions: [q(4, { multi_select: true })] }), null);
    assert.match(check({ questions: [] }), /at least 1/);
    assert.match(check({ questions: [q(), q(), q(), q(), q()] }), /at most 4/);
    assert.match(check({ questions: [q(1)] }), /at least 2/);
    assert.match(check({ questions: [q(5)] }), /at most 4/);
    assert.match(check({ questions: [{ question: "Which?", options: q().options }] }), /header is required/);
    assert.match(check({ questions: [q(2, { other: true })] }), /other is not allowed/);
  });

  test("result texts", () => {
    const qs = [{ question: "Auth?" }, { question: "Extras?" }, { question: "Name?" }];
    assert.equal(
      formatAnswer(qs, { answers: [["OAuth 2.0"], ["Logs", "Metrics"], []] }),
      'The user answered:\n"Auth?" → OAuth 2.0\n"Extras?" → Logs, Metrics\n"Name?" → (skipped)',
    );
    assert.equal(
      formatAnswer(qs, { dismissed: true }),
      "The user dismissed the questions without answering. Decide yourself, and don't ask them again.",
    );
    assert.equal(
      formatAnswer(qs, { dismissed: true, reason: "The client closed its input." }),
      "The questions were dismissed: The client closed its input. Decide yourself, and don't ask them again.",
    );
  });

  test("the line prompt: a number picks, 1,3 picks several where allowed, other text is typed, empty skips", () => {
    const opts = [{ label: "Logs" }, { label: "Metrics" }, { label: "Traces" }];
    assert.deepEqual(parseLineAnswer("2", opts, false), ["Metrics"]);
    assert.deepEqual(parseLineAnswer(" 1, 3 ", opts, true), ["Logs", "Traces"]);
    assert.deepEqual(parseLineAnswer("3,3", opts, true), ["Traces"]);
    assert.deepEqual(parseLineAnswer("1,3", opts, false), ["1,3"], "several numbers on a single choice are text");
    assert.deepEqual(parseLineAnswer("7", opts, false), ["7"], "out of range is text");
    assert.deepEqual(parseLineAnswer("Prometheus", opts, false), ["Prometheus"]);
    assert.deepEqual(parseLineAnswer("   ", opts, false), []);
  });
});

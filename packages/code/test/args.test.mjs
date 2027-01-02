// The command line's option checks, without starting pure.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { HELP, parseAllow, parseArgs, parseMaxTurns, parseMcpWait, parsePassEnv, parsePreset, parseTools } from "../dist/cli/args.js";

describe("cli args", () => {
  test("--preset: the flag, else the config file, else code", () => {
    assert.equal(parsePreset(undefined, undefined), "code");
    assert.equal(parsePreset(undefined, "core"), "core");
    assert.equal(parsePreset("code", "core"), "code");
    assert.throws(() => parsePreset("minimal", undefined), /--preset takes core or code \(got "minimal"\)/);
    assert.match(HELP, /--preset <name>/);
  });

  test("options and positionals", () => {
    const { opt, positionals } = parseArgs(["-m", "openai/x", "--pass-env", "A", "--pass-env", "B", "fix", "it"]);
    assert.equal(opt.model, "openai/x");
    assert.deepEqual(opt["pass-env"], ["A", "B"]);
    assert.equal(opt["max-turns"], undefined, "no limit unless one is set");
    assert.equal(opt.yes, false);
    assert.deepEqual(positionals, ["fix", "it"]);
    assert.throws(() => parseArgs(["--nope"]), /Unknown option '--nope'/);
    assert.match(HELP, /^pure — a minimal, composable coding agent/);
  });

  test("tools, approvals, turns and pass-through variables", () => {
    assert.deepEqual(
      parseTools(undefined).map((t) => t.name),
      ["read", "write", "edit", "shell"],
    );
    assert.deepEqual(
      parseTools("read, grep").map((t) => t.name),
      ["read", "grep"],
    );
    assert.deepEqual(parseTools("read,none"), []);
    assert.throws(() => parseTools("read,toString"), /unknown tool "toString" \(available: /);
    assert.deepEqual([...parseAllow(false, undefined)], ["read"]);
    assert.deepEqual([...parseAllow(false, "write")], ["read", "write"]);
    assert.deepEqual([...parseAllow(true, "bogus")], ["read", "write", "exec"]);
    assert.throws(() => parseAllow(false, "write,root"), /--allow takes write, exec, protected or all \(got "root"\)/);
    assert.equal(parseMaxTurns("7"), 7);
    for (const bad of ["0", "1.5", "x"]) assert.throws(() => parseMaxTurns(bad), /--max-turns must be a positive integer/);
    assert.deepEqual(parsePassEnv(["A,B", " C "], { PURE_PASS_ENV: "D" }), ["A", "B", "C", "D"]);
    assert.deepEqual(
      [undefined, "", "0", "2.5"].map((v) => parseMcpWait({ PURE_MCP_WAIT: v })),
      [10_000, 10_000, 0, 2_500],
    );
    for (const v of ["x", "-1", "3601"]) assert.throws(() => parseMcpWait({ PURE_MCP_WAIT: v }), /PURE_MCP_WAIT must be a number of seconds/);
    assert.throws(() => parsePassEnv(["A=1"], {}), /--pass-env takes variable names \(got "A=1"\)/);
  });
});

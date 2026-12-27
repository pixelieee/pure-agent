// Which processes are ended on Windows: those of the command, also where Windows lost the link between them, and no other.
import assert from "node:assert/strict";
import { test } from "node:test";
import { endWindowsTree } from "../dist/windows-tree.js";

const SELF = 10;
const ROOT = 100;
const ps = (...rows) =>
  [
    "      PID    PPID    PGID     WINPID   TTY         UID    STIME COMMAND",
    ...rows.map(([pid, ppid, pgid, winpid, start = "02:10:03"]) => {
      const numbers = [pid, ppid, pgid, winpid].map((n) => String(n).padStart(8)).join("");
      return `${numbers}  ?         197610 ${start} /usr/bin/bash`;
    }),
  ].join("\n");
const killed = (...pairs) =>
  pairs.map(([p, of]) => `SUCCESS: The process with PID ${p} (child process of PID ${of}) has been terminated.\r\n`).join("");

/** Runs the steps with these answers; returns the pids given to each taskkill, and whether the root was ended. */
function run(answers, only = {}) {
  let ended = true;
  const steps = endWindowsTree(ROOT, { taskkill: "taskkill", ps: "ps", alive: () => true, notEnded: () => (ended = false), ...only });
  const kills = [];
  for (let step = steps.next(); !step.done; step = steps.next(answers.shift())) {
    const { kind, program, args } = step.value;
    assert.equal(program, kind === "kill" ? "taskkill" : "ps");
    if (kind === "kill") {
      assert.deepEqual(args.slice(-2), ["/T", "/F"]);
      kills.push(
        args
          .slice(0, -2)
          .filter((a) => a !== "/pid")
          .map(Number),
      );
    }
    assert.ok(answers.length, `no answer for ${program}`);
  }
  assert.deepEqual(answers, [], "every answer was used");
  return { kills, ended };
}

// MSYS2 pids 51 to 55, Windows pids 100 and up; a parent of 1 means none. The shell (51) is a child of the wrapper that is the root.
const shell = [51, 1, 51, 101];
const script = [52, 51, 51, 102];
const server = [53, 52, 51, 103];
const foreign = [
  [7, 1, 7, 700],
  [8, 7, 7, 800],
];

test("what taskkill did not find is ended by its Windows pid; others are left alone", () => {
  const r = run([
    ps(...foreign, shell, script, server),
    killed([101, ROOT], [ROOT, SELF]),
    ps(...foreign, script, server),
    killed([102, 5], [103, 102]),
    ps(...foreign),
  ]);
  assert.deepEqual(r, { kills: [[ROOT], [102, 103]], ended: true });
});

test("a pid that another process has by now does not count; one that a program was started in with exec does", () => {
  const [reused, below, exec] = [
    [52, 1, 52, 900, "02:10:09"],
    [60, 52, 52, 901, "02:10:09"],
    [53, 1, 51, 203],
  ];
  const r = run([ps(shell, script, server), killed([101, ROOT], [ROOT, SELF]), ps(reused, below, exec), killed([203, 5]), ps(reused, below)]);
  assert.deepEqual(r, { kills: [[ROOT], [203]], ended: true });
});

test("the start of a process of an earlier day", () => {
  const old = [53, 52, 51, 103, "Dec 26"];
  const r = run([ps(shell, script, old), killed([101, ROOT], [ROOT, SELF]), ps(old), killed([103, 5]), ps()]);
  assert.deepEqual(r.kills, [[ROOT], [103]]);
});

test("nothing is left: one kill", () => {
  assert.deepEqual(run([ps(...foreign, shell), killed([101, ROOT], [ROOT, SELF]), ps(...foreign)]), { kills: [[ROOT]], ended: true });
});

test("a process that appeared meanwhile is found by the group, its parent being gone", () => {
  const late = [54, 1, 51, 104];
  const r = run([ps(shell, script), killed([101, ROOT], [ROOT, SELF]), ps(...foreign, late), killed([104, 102]), ps(...foreign)]);
  assert.deepEqual(r.kills, [[ROOT], [104]]);
});

test("a group that another process leads does not count, nor does this process", () => {
  // The shell is in the group of whoever started this process, and this process is in the table too.
  const [mine, friend, inGroup] = [
    [20, 1, 20, SELF],
    [21, 20, 20, 210],
    [55, 20, 20, 101],
  ];
  const r = run([ps(mine, friend, inGroup), killed([101, ROOT], [ROOT, SELF]), ps(mine, friend)]);
  assert.deepEqual(r.kills, [[ROOT]]);
});

test("the output of taskkill is read in any language", () => {
  const chinese = "成功: 已终止 PID 101 (属于 PID 100 子进程)的进程。\r\n成功: 已终止 PID 100 (属于 PID 10 子进程)的进程。\r\n";
  const r = run([ps(shell, script), Buffer.from(chinese).toString("latin1"), ps(script), killed([102, 5]), ps()]);
  assert.deepEqual(r, { kills: [[ROOT], [102]], ended: true });
});

test("a command that has ended by itself is not killed: its pid may be another process's", () => {
  assert.deepEqual(run([ps(shell)], { alive: () => false }), { kills: [], ended: true });
});

test("without ps, or when taskkill fails: what taskkill can do, and whether it did", () => {
  assert.deepEqual(run([killed([ROOT, SELF])], { ps: undefined }), { kills: [[ROOT]], ended: true });
  assert.deepEqual(run([""], { ps: undefined }), { kills: [[ROOT]], ended: false });
});

test("a process that can't be ended doesn't keep it busy for ever", () => {
  const stuck = ps(shell, script);
  const answers = [stuck, killed([101, ROOT], [ROOT, SELF]), ...Array.from({ length: 5 }, () => [ps(script), ""]).flat()];
  assert.equal(run(answers).kills.length, 6);
});

test("the parent that taskkill names does not count: its pid may be another process's by now", () => {
  const other = [60, 1, 60, 900];
  const below = [61, 60, 60, 901];
  const r = run([ps(shell, script, other, below), killed([101, ROOT], [ROOT, SELF]), ps(script, other, below), killed([102, 900]), ps(other, below)]);
  assert.deepEqual(r.kills, [[ROOT], [102]]);
});

test("a look that gave nothing in time does not keep the command from being ended", () => {
  assert.deepEqual(run(["", killed([ROOT, SELF])]), { kills: [[ROOT]], ended: true });
});

test("many processes are ended in groups, as a command line has a limit", () => {
  const many = Array.from({ length: 450 }, (_, i) => [1000 + i, 51, 51, 5000 + i]);
  const r = run([ps(shell, ...many), killed([101, ROOT], [ROOT, SELF]), ps(...many), "", "", "", ps()]);
  assert.deepEqual(
    r.kills.map((k) => k.length),
    [1, 200, 200, 50],
  );
});

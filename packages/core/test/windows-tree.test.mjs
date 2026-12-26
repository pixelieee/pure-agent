// Which processes are ended on Windows: those of the command, also where Windows lost the link between them, and no other.
import assert from "node:assert/strict";
import { test } from "node:test";
import { endWindowsTree } from "../dist/windows-tree.js";

const SELF = 10;
const ROOT = 100;
const tools = { taskkill: "taskkill", ps: "ps" };
const ps = (...rows) =>
  [
    "      PID    PPID    PGID     WINPID   TTY         UID    STIME COMMAND",
    ...rows.map((r) => `${r.map((n) => String(n).padStart(8)).join("")}  ?         197610 02:10:03 /usr/bin/bash`),
  ].join("\n");
const killed = (...pairs) =>
  pairs.map(([p, of]) => `SUCCESS: The process with PID ${p} (child process of PID ${of}) has been terminated.\r\n`).join("");

/** Runs the steps with these answers; returns the pids given to each taskkill, and the generator's result. */
function run(answers, { alive = () => true, ...only } = {}) {
  const steps = endWindowsTree(ROOT, SELF, { ...tools, ...only }, alive);
  const kills = [];
  let step = steps.next();
  while (!step.done) {
    const [program, args] = step.value;
    if (program === "taskkill") {
      assert.deepEqual(args.slice(-2), ["/T", "/F"]);
      kills.push(
        args
          .slice(0, -2)
          .filter((a) => a !== "/pid")
          .map(Number),
      );
    }
    assert.ok(answers.length, `no answer for ${program}`);
    step = steps.next(answers.shift());
  }
  assert.deepEqual(answers, [], "every answer was used");
  return { kills, ended: step.value };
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

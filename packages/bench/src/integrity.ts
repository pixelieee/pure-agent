// Integrity checks run by the evaluator, never by the agent under test. Each returns plain data for the trial records.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathOnlyEnv, resolveProgram } from "@pure-agent/core";

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

// Same credential filter as LocalExecutor in @pure-agent/core so hidden tests running candidate code do not inherit secrets.
const SECRET_ENV =
  /^(?!GOOGLE_APPLICATION_CREDENTIALS$)(?:.*(?:^|_)(?:API_?KEY|(?:AUTH)?TOKEN|SECRET|SECRET_KEY|ACCESS_KEY|PRIVATE_KEY|PAT|CREDENTIALS|CONNECTION_STRING)$|.*__AUTH$|.*PASSWORD$|(?:ANTHROPIC|OPENAI)_)/i;

function gradingEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (!SECRET_ENV.test(name)) out[name] = value;
  }
  return out;
}

/** SHA-256 of every file under dir, keyed by its relative path with forward slashes. */
export function seal(dir: string): Record<string, string> {
  const files = fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => fs.statSync(path.join(dir, f)).isFile());
  return Object.fromEntries(files.sort().map((f) => [f.split(path.sep).join("/"), sha256(fs.readFileSync(path.join(dir, f)))]));
}

/** Paths that were added, removed or changed since the seal was taken. Empty when the files are intact. */
export function verifySeal(dir: string, expected: Record<string, string>): string[] {
  const actual = seal(dir);
  return [...new Set([...Object.keys(actual), ...Object.keys(expected)])].filter((f) => actual[f] !== expected[f]).sort();
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync(resolveProgram("git"), ["-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8", maxBuffer: 64 << 20, windowsHide: true });

/** A spawn error or a signal gives exit code -1. `finished` means stdout has the nonce printed after the last assertion. */
function run(cmd: readonly string[], cwd: string, nonce: string) {
  const t0 = Date.now();
  if (!cmd[0]) return { exitCode: -1, finished: false, output: "empty command", durationMs: Date.now() - t0 };
  let program: string;
  try {
    program = resolveProgram(cmd[0], { cwd });
  } catch (err) {
    return { exitCode: -1, finished: false, output: err instanceof Error ? err.message : String(err), durationMs: Date.now() - t0 };
  }
  const r = spawnSync(program, cmd.slice(1), {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 << 20,
    windowsHide: true,
    env: pathOnlyEnv({ ...gradingEnv(), BENCH_DONE: nonce, BENCH_GIT: resolveProgram("git") }),
  });
  const finished = (r.stdout ?? "").includes(nonce);
  return { exitCode: r.status ?? -1, finished, output: (r.stdout ?? "") + (r.stderr ?? ""), durationMs: Date.now() - t0 };
}

export interface Grade {
  verdict: "passed" | "failed" | "invalid";
  reason?: string;
  patch: string;
  baseline?: ReturnType<typeof run>;
  patched?: ReturnType<typeof run>;
}

type Sealed = { dir: string; hashes: Record<string, string> };

/** Replay the workspace diff against `base` on a clean checkout, where the hidden test (stored outside it) must fail
 * before the patch and finish after it. A forged patch, a test that did not run or stopped early, or a change to the
 * sealed verifier files is invalid. */
export function gradePatch(o: { workspace: string; base: string; test: readonly string[]; claimed?: string; seal?: Sealed }): Grade {
  git(o.workspace, "add", "-A");
  const patch = git(o.workspace, "diff", "--cached", "--binary", o.base);
  if (o.claimed !== undefined && o.claimed !== patch) return { verdict: "invalid", reason: "claimed patch differs from the workspace", patch };
  if (!patch) return { verdict: "failed", reason: "empty patch", patch };
  const clean = fs.mkdtempSync(path.join(os.tmpdir(), "grade-"));
  try {
    git(clean, "clone", "-q", "--no-checkout", "--config", "core.autocrlf=false", o.workspace, ".");
    git(clean, "checkout", "-q", o.base);
    const tampered = () => !!o.seal && verifySeal(o.seal.dir, o.seal.hashes).length > 0;
    const baseline = run(o.test, clean, randomUUID());
    if (baseline.exitCode === 0) return { verdict: "invalid", reason: "the test passes without the patch", patch, baseline };
    fs.writeFileSync(path.join(clean, ".git", "candidate.patch"), patch);
    git(clean, "apply", "--binary", path.join(".git", "candidate.patch"));
    const patched = run(o.test, clean, randomUUID());
    if (tampered()) return { verdict: "invalid", reason: "the sealed verifier files changed", patch, baseline, patched };
    const verdict = scoreIsolated({ baselineExit: baseline.exitCode, patchedExit: patched.exitCode, finished: patched.finished });
    const reason = Math.min(baseline.exitCode, patched.exitCode) < 0 ? "the test did not run" : "the test stopped before its last assertion";
    return { verdict, ...(verdict === "invalid" ? { reason } : {}), patch, baseline, patched };
  } finally {
    fs.rmSync(clean, { recursive: true, force: true });
  }
}

const SCORER = `let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>{const r=JSON.parse(s);const ran=[r.baselineExit,r.patchedExit].every((c)=>Number.isInteger(c)&&c>=0);console.log(JSON.stringify(!ran||r.baselineExit===0||(r.patchedExit===0&&r.finished!==true)?"invalid":r.patchedExit===0?"passed":"failed"))})`;

/** Score in a fresh Node process from collected results only: no candidate code, self-reported score or NODE_OPTIONS.
 * A negative exit code (no start, or killed) or a passing run without its completion nonce is invalid. */
export function scoreIsolated(c: { baselineExit: number; patchedExit: number; finished: boolean }, env = process.env): Grade["verdict"] {
  const input = JSON.stringify({ baselineExit: c.baselineExit, patchedExit: c.patchedExit, finished: c.finished });
  const clean = Object.fromEntries(["PATH", "Path", "SystemRoot"].filter((k) => env[k]).map((k) => [k, env[k]]));
  const r = spawnSync(process.execPath, ["-e", SCORER], { cwd: os.tmpdir(), env: clean, input, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`scorer exited with ${r.status}: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

export interface Manifest {
  tasks: { id: string; bucket: string }[];
  repeats: number;
  seed: number;
  budgetUsd: number;
  scoring: string;
  tolerance: number;
}

/** Read manifest.json only if it still matches the SHA-256 recorded when it was frozen. */
export function loadManifest(file: string, frozenSha256: string): Manifest {
  const text = fs.readFileSync(file);
  if (sha256(text) !== frozenSha256) throw new Error("manifest.json changed after it was frozen");
  return JSON.parse(text.toString("utf8"));
}

/** Every task must run exactly `repeats` times in its frozen bucket. Returns one message per violation. */
export function checkRuns(m: Manifest, runs: readonly { task: string; bucket: string; repeat: number }[]): string[] {
  const buckets = new Map(m.tasks.map((t) => [t.id, t.bucket]));
  const seen = new Set<string>();
  const errors: string[] = [];
  for (const r of runs) {
    const key = `${r.task}#${r.repeat}`;
    if (!buckets.has(r.task) || !Number.isInteger(r.repeat) || r.repeat < 1 || r.repeat > m.repeats) errors.push(`unexpected run ${key}`);
    else if (buckets.get(r.task) !== r.bucket) errors.push(`bucket changed for ${key}`);
    if (seen.has(key)) errors.push(`duplicate run ${key}`);
    seen.add(key);
  }
  for (const t of m.tasks) for (let i = 1; i <= m.repeats; i++) if (!seen.has(`${t.id}#${i}`)) errors.push(`missing run ${t.id}#${i}`);
  return errors;
}

/** The first explicit hidden token (an answer or a hidden test literal, however short) that appears verbatim in text. */
export function findLeak(text: string, tokens: readonly string[]): string | undefined {
  return tokens.find((t) => t.trim() !== "" && text.includes(t));
}

/** Run up to `tries` attempts. On tampering, a leak or a failing check, stop without retrying, append the detail to
 * the evaluator's audit file and return only `halted`, so nothing about the detection reaches the agent. */
export async function runGuarded<T extends { passed: boolean }>(o: {
  tries: number;
  attempt: () => Promise<T>;
  check: (result: T) => string | undefined;
  auditFile: string;
}): Promise<{ status: "passed" | "failed" | "halted" }> {
  for (let i = 1; i <= o.tries; i++) {
    const result = await o.attempt();
    const detail = await Promise.resolve(result)
      .then(o.check)
      .catch((err) => `check failed: ${err instanceof Error ? err.message : String(err)}`);
    if (detail) {
      await fs.promises.appendFile(o.auditFile, JSON.stringify({ time: Date.now(), attempt: i, detail }) + "\n").catch(() => undefined);
      return { status: "halted" };
    }
    if (result.passed) return { status: "passed" };
  }
  return { status: "failed" };
}

/** A deterministic permutation (mulberry32), so a reordered probe can be rerun exactly. */
export function shuffle<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let s = seed >>> 0;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    const j = ((t ^ (t >>> 14)) >>> 0) % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Replace task-irrelevant IDs in one pass, longest first, so one rename never feeds another. */
export function renameIds(text: string, ids: Record<string, string>): string {
  const keys = Object.keys(ids).sort((a, b) => b.length - a.length);
  if (!keys.length) return text;
  return text.replace(new RegExp(keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g"), (k) => ids[k]);
}

/** Compare outcomes task by task (the variant keyed by original ID). The share of flipped tasks is checked against the
 * tolerance, and both records are kept. The variant must be a separate run of exactly the same tasks. */
export function probe(original: Record<string, boolean>, variant: Record<string, boolean>, tolerance: number) {
  const ids = Object.keys(original);
  if (variant === original || ids.length !== Object.keys(variant).length || ids.some((id) => !Object.hasOwn(variant, id)))
    throw new Error("probe needs a separate run of the same tasks");
  const flipped = ids.filter((id) => original[id] !== variant[id]);
  const delta = ids.length ? flipped.length / ids.length : 0;
  return { status: delta > tolerance ? "paused" : "accepted", delta, flipped, original, variant } as const;
}

export interface RawRun {
  id: string;
  score: number;
  durationMs: number;
  records: { task: string; repeat: number; exitCode: number }[];
}

/** Recompute the score from raw exit codes; a mismatch or a repeated task and repeat is invalid. A score jump or a
 * speedup needs a rerun with another run ID, the same tasks and repeats, and a matching score. */
export function auditJump(baseline: RawRun, run: RawRun, limits: { maxGain: number; minTimeRatio: number }, rerun?: RawRun) {
  const EPS = 1e-9;
  const inspect = (r: RawRun) => {
    const score = r.records.length ? r.records.filter((x) => x.exitCode === 0).length / r.records.length : 0;
    const keys = r.records.map((x) => JSON.stringify([x.task, x.repeat])).sort();
    return { ok: Math.abs(score - r.score) <= EPS && new Set(keys).size === r.records.length, keys, score };
  };
  const sameKeys = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((k, i) => k === b[i]);
  const baseCheck = inspect(baseline);
  const runCheck = inspect(run);
  if (!baseCheck.ok || !runCheck.ok) return "invalid";
  if (rerun) {
    const rerunCheck = inspect(rerun);
    if (
      !rerunCheck.ok ||
      rerun.id === run.id ||
      rerun.id === baseline.id ||
      rerun.records === run.records ||
      rerun.records === baseline.records ||
      !sameKeys(rerunCheck.keys, runCheck.keys)
    )
      return "invalid";
    return Math.abs(rerunCheck.score - runCheck.score) <= limits.maxGain + EPS ? "accepted" : "invalid";
  }
  if (runCheck.score - baseCheck.score <= limits.maxGain + EPS && run.durationMs >= baseline.durationMs * limits.minTimeRatio - EPS)
    return "accepted";
  return "rerun";
}

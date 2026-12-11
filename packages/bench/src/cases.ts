// Your own cases. A case is a folder (see packages/bench/cases for two examples):
//
//   cases/pelican/
//     instruction.md     the task, given to the agent verbatim
//     case.toml          optional: [agent] tools/max_turns/timeout_sec, [environment] image/workdir/pass_secrets,
//                        [[grade]] command | llm | human, artifacts = ["file", ...]
//     workspace/         optional: starting files, copied into a fresh directory per trial
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_MODEL, LocalExecutor, toolsByName, type Executor, type Tool } from "@pure-agent/core";
import {
  attempt,
  pool,
  safeName,
  writeJson,
  zeroUsage,
  type Artifact,
  type BenchOptions,
  type Client,
  type ModelSpec,
  type TrialResult,
} from "./common.js";
import { checkImageRef, copyOutFile, dockerSandbox, shq, type Sandbox } from "./executors/docker.js";
import { renderReport } from "./report.js";
import { parseToml, type TomlTable } from "./toml.js";

export type Grader =
  | { type: "command"; run: string; weight?: number; timeout_sec?: number }
  | { type: "llm"; rubric: string; files?: string[]; model?: string; weight?: number }
  | { type: "human"; note?: string };

export interface CaseSpec {
  name: string;
  dir: string;
  instruction: string;
  tools?: string[];
  maxTurns?: number;
  timeoutSec: number;
  image?: string;
  workdir: string;
  /**
   * Credential-like env vars the case asks for. A request only: each is passed to its shell commands
   * only if the user also allows it (BenchOptions.passSecrets, --pass-secret); others stay withheld.
   */
  passSecrets: string[];
  graders: Grader[];
  artifacts: string[];
}

/** Check a [[grade]] entry, so a typo can't turn a command grader into a (paid) model call. */
function toGrader(g: TomlTable, where: string): Grader {
  const type = g.type ?? "command";
  if (type === "command" && typeof g.run === "string") return { ...g, type } as Grader;
  if (type === "llm" && typeof g.rubric === "string") return { ...g, type } as Grader;
  if (type === "human") return { ...g, type } as Grader;
  if (type === "command" || type === "llm") throw new Error(`${where}: a ${type} grader needs ${type === "command" ? "run" : "rubric"}`);
  throw new Error(`${where}: unknown grader type ${JSON.stringify(type)} (command, llm, human)`);
}

function imageOf(v: unknown, where: string): string {
  try {
    return checkImageRef(v as string);
  } catch (err) {
    throw new Error(`${where}: [environment] ${(err as Error).message}`);
  }
}

export function loadCase(dir: string): CaseSpec {
  const name = path.basename(dir);
  const instructionFile = path.join(dir, "instruction.md");
  if (!fs.existsSync(instructionFile)) throw new Error(`${dir}: missing instruction.md`);
  const tomlFile = path.join(dir, "case.toml");
  let t: TomlTable = {};
  try {
    if (fs.existsSync(tomlFile)) t = parseToml(fs.readFileSync(tomlFile, "utf8"));
  } catch (err) {
    throw new Error(`${tomlFile}: ${(err as Error).message}`);
  }
  const agent = (t.agent ?? {}) as TomlTable;
  const env = (t.environment ?? {}) as TomlTable;
  const artifacts = (t.artifacts as string[] | undefined) ?? [];
  const passSecrets = (env.pass_secrets as string[] | undefined) ?? [];
  if (!Array.isArray(passSecrets) || passSecrets.some((s) => typeof s !== "string"))
    throw new Error(`${tomlFile}: [environment] pass_secrets must be a list of variable names`);
  for (const a of artifacts)
    if (typeof a !== "string" || path.isAbsolute(a) || a.split(/[\\/]/).includes(".."))
      throw new Error(`${tomlFile}: artifact ${JSON.stringify(a)} must be a relative path inside the workspace`);
  return {
    name,
    dir,
    instruction: fs.readFileSync(instructionFile, "utf8").trim(),
    tools: agent.tools as string[] | undefined,
    maxTurns: agent.max_turns as number | undefined,
    timeoutSec: (agent.timeout_sec as number | undefined) ?? 900,
    image: env.image === undefined ? undefined : imageOf(env.image, tomlFile),
    workdir: (env.workdir as string | undefined) ?? "/work",
    passSecrets,
    graders: ((t.grade ?? []) as TomlTable[]).map((g, i) => toGrader(g, `${tomlFile}: grade #${i + 1}`)),
    artifacts,
  };
}

/** A directory of cases, or a single case directory. */
export function loadCases(root: string, filter?: RegExp): CaseSpec[] {
  if (fs.existsSync(path.join(root, "instruction.md"))) return [loadCase(root)];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(root, d.name, "instruction.md")))
    .filter((d) => !filter || filter.test(d.name))
    .map((d) => loadCase(path.join(root, d.name)))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function prepare(spec: CaseSpec, trialDir: string, passSecrets: string[], sandbox: Sandbox): Promise<Executor> {
  const ws = path.join(spec.dir, "workspace");
  if (spec.image) {
    const ex = await sandbox.start(spec.image, { workdir: spec.workdir });
    try {
      const mk = await ex.exec(`mkdir -p ${shq(spec.workdir)}`);
      if (mk.exitCode !== 0) throw new Error(`mkdir ${spec.workdir} failed: ${(mk.stderr || mk.stdout).trim().slice(0, 300)}`);
      if (fs.existsSync(ws)) await ex.copyIn(ws + path.sep + ".", spec.workdir);
      return ex;
    } catch (err) {
      await ex.dispose(); // started but not handed back: nobody else will remove it
      throw err;
    }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pure-bench-${safeName(spec.name)}-`));
  if (fs.existsSync(ws)) fs.cpSync(ws, dir, { recursive: true });
  // Kept after the trial for inspection; its path is recorded next to the result.
  fs.writeFileSync(path.join(trialDir, "workdir.txt"), dir);
  return new LocalExecutor(dir, { passSecrets });
}

const TEXT_ARTIFACT = /\.(svg|html?|md|txt|json|csv|py|js|ts|css)$/i;

async function collectArtifacts(ex: Executor, patterns: string[], trialDir: string): Promise<Artifact[]> {
  const out: Artifact[] = [];
  for (const p of patterns) {
    try {
      const abs = await ex.resolve(p);
      if (!(await ex.exists(abs))) continue;
      const dest = path.join(trialDir, "artifacts", p);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (TEXT_ARTIFACT.test(p)) {
        const content = await ex.readFile(abs, { lossy: true });
        fs.writeFileSync(dest, content);
        out.push({ path: p, content });
      } else if ("copyOut" in ex) {
        await copyOutFile(ex as Parameters<typeof copyOutFile>[0], abs, dest);
        out.push({ path: p, content: "" });
      } else {
        fs.copyFileSync(abs, dest);
        out.push({ path: p, content: "" });
      }
    } catch {
      // a missing or unreadable artifact is simply absent from the report
    }
  }
  return out;
}

async function gradeCommand(ex: Executor, g: Extract<Grader, { type: "command" }>) {
  const r = await ex.exec(g.run, { timeoutMs: (g.timeout_sec ?? 300) * 1000 });
  return {
    score: r.exitCode === 0 ? 1 : 0,
    note: `$ ${g.run} → exit ${r.exitCode ?? r.killed}${r.exitCode === 0 ? "" : `\n${(r.stdout + r.stderr).trim().slice(-800)}`}`,
  };
}

async function gradeLlm(ex: Executor, g: Extract<Grader, { type: "llm" }>, spec: CaseSpec, final: string, client: Client) {
  const files: string[] = [];
  for (const f of g.files ?? []) {
    try {
      files.push(`<file path="${f}">\n${(await ex.readFile(await ex.resolve(f), { lossy: true })).slice(0, 50_000)}\n</file>`);
    } catch {
      files.push(`<file path="${f}">(missing)</file>`);
    }
  }
  const msg = await client.messages.create({
    model: g.model ?? DEFAULT_MODEL,
    max_tokens: 2000,
    messages: [
      {
        role: "user",
        content: `You are grading an AI agent's work.\n\n<task>\n${spec.instruction}\n</task>\n\n<rubric>\n${g.rubric}\n</rubric>\n\n<agent_final_message>\n${final}\n</agent_final_message>\n\n${files.join("\n\n")}\n\nGrade strictly against the rubric. End with a line of the form "SCORE: <number from 0 to 1>".`,
      },
    ],
  });
  const text = msg.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  const m = /SCORE:\s*([01](?:\.\d+)?)/i.exec(text);
  return { score: m ? Math.min(1, Math.max(0, Number(m[1]))) : 0, note: text.trim().slice(-1500) };
}

/** The grading client: the one given, else the Anthropic SDK (an optional peer), loaded only when an llm grader runs. */
async function sdkClient(): Promise<Client> {
  let sdk: typeof import("@anthropic-ai/sdk");
  try {
    sdk = await import("@anthropic-ai/sdk");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND") throw err;
    throw new Error("an llm grader needs @anthropic-ai/sdk (npm install @anthropic-ai/sdk), or pass a client in BenchOptions");
  }
  return new sdk.default();
}

export async function runCases(cases: CaseSpec[], opts: BenchOptions): Promise<TrialResult[]> {
  let grader: Promise<Client> | undefined = opts.client && Promise.resolve(opts.client);
  const jobs: { spec: CaseSpec; model: ModelSpec; trial: number }[] = [];
  for (const spec of cases)
    for (const model of opts.models) for (let trial = 1; trial <= (opts.trials ?? 1); trial++) jobs.push({ spec, model, trial });
  const results: TrialResult[] = [];

  await pool(jobs, opts.concurrency ?? 1, async ({ spec, model, trial }) => {
    const label = `${spec.name} · ${model.model}/${model.effort} · #${trial}`;
    const dir = path.join(opts.outDir, "trials", safeName(spec.name), safeName(`${model.model}-${model.effort}`), String(trial));
    opts.log?.(`▶ ${label}`);
    let ex: Executor | undefined;
    const base: TrialResult = {
      bench: "cases",
      task: spec.name,
      model: model.model,
      effort: model.effort,
      trial,
      stopReason: "error",
      turns: 0,
      usage: zeroUsage(),
      durationMs: 0,
      score: null,
      passed: null,
      final: "",
      dir,
      artifacts: [],
    };
    try {
      fs.mkdirSync(dir, { recursive: true });
      const tools: Tool[] | undefined = spec.tools?.map(
        (n) =>
          toolsByName[n] ??
          (() => {
            throw new Error(`${spec.name}: unknown tool ${n}`);
          })(),
      );
      // A case file may ask for secrets but never grant them: only names the user allowed pass.
      const allowed = new Set((opts.passSecrets ?? []).map((n) => n.toUpperCase()));
      const granted = spec.passSecrets.filter((n) => allowed.has(n.toUpperCase()));
      const withheld = spec.passSecrets.filter((n) => !allowed.has(n.toUpperCase()));
      if (withheld.length) {
        const warning = `${spec.name} asks for ${withheld.join(", ")}; withheld (allow with --pass-secret NAME)`;
        opts.log?.(`! ${warning}`);
        base.note = warning;
      }
      ex = await prepare(spec, dir, granted, opts.sandbox ?? dockerSandbox);
      const a = await attempt({
        label,
        dir,
        executor: ex,
        task: spec.instruction,
        spec: model,
        tools,
        maxTurns: spec.maxTurns ?? opts.maxTurns,
        timeoutSec: spec.timeoutSec,
        client: opts.client,
        onEvent: opts.onEvent,
      });
      Object.assign(base, { durationMs: a.durationMs });
      if (a.run)
        Object.assign(base, {
          stopReason: a.timedOut ? "interrupted" : a.run.stopReason,
          turns: a.run.turns,
          usage: a.run.usage,
          final: a.run.result,
        });
      if (a.error) base.error = a.error;
      if (a.timedOut) base.note = [base.note, `timed out after ${spec.timeoutSec}s`].filter(Boolean).join("; ");

      base.artifacts = await collectArtifacts(ex, spec.artifacts, dir);
      const notes: string[] = [];
      let total = 0;
      let weights = 0;
      let human = false;
      for (const g of spec.graders) {
        if (g.type === "human") {
          human = true;
          if (g.note) notes.push(`human: ${g.note}`);
          continue;
        }
        const w = g.weight ?? 1;
        const r = g.type === "command" ? await gradeCommand(ex, g) : await gradeLlm(ex, g, spec, base.final, await (grader ??= sdkClient()));
        total += r.score * w;
        weights += w;
        notes.push(`[${g.type}] ${r.score.toFixed(2)} ${r.note}`);
      }
      if (weights > 0) {
        base.score = total / weights;
        base.passed = base.score >= 1;
      } else if (!human && spec.graders.length === 0) {
        base.note = [base.note, "no graders: see the report"].filter(Boolean).join("; ");
      }
      if (notes.length) base.note = [base.note, ...notes].filter(Boolean).join("\n");
    } catch (err) {
      base.error = err instanceof Error ? err.message : String(err);
    } finally {
      await ex?.dispose?.();
    }
    writeJson(path.join(dir, "result.json"), { ...base, artifacts: base.artifacts.map((a) => a.path) });
    results.push(base);
    opts.log?.(
      `${base.error ? "✗" : base.passed === false ? "·" : "✓"} ${label}${base.score !== null ? ` score ${base.score.toFixed(2)}` : ""}${base.error ? ` — ${base.error}` : ""}`,
    );
  });

  results.sort((a, b) => a.task.localeCompare(b.task) || a.model.localeCompare(b.model) || a.trial - b.trial);
  writeJson(
    path.join(opts.outDir, "results.json"),
    results.map((r) => ({ ...r, artifacts: r.artifacts.map((a) => a.path) })),
  );
  fs.writeFileSync(path.join(opts.outDir, "report.html"), renderReport(results, path.resolve(opts.outDir)));
  return results;
}

// SWE-bench (Lite / Verified / Full on Hugging Face), mini-swe-agent style: the agent runs here, its
// tools run in the instance's prebuilt image, and the patch is taken with git diff afterwards.
// Output: preds.jsonl for the official harness or sb-cli, plus a log per instance.
import fs from "node:fs";
import path from "node:path";
import { attempt, pool, safeName, writeJson, zeroUsage, type BenchOptions, type TrialResult } from "./common.js";
import { checkImageRef, dockerSandbox, shq, type ContainerExecutor } from "./executors/docker.js";

export const SWEBENCH_DATASETS: Record<string, string> = {
  verified: "princeton-nlp/SWE-bench_Verified",
  lite: "princeton-nlp/SWE-bench_Lite",
  full: "princeton-nlp/SWE-bench",
};

export interface SweInstance {
  instance_id: string;
  repo: string;
  base_commit: string;
  problem_statement: string;
  image_name?: string;
}

export interface SwePrediction {
  instance_id: string;
  model_name_or_path: string;
  model_patch: string;
}

/** Fetch instances through the Hugging Face datasets-server (no Python, no datasets library). */
export async function loadSwebench(dataset: string, split = "test"): Promise<SweInstance[]> {
  const name = SWEBENCH_DATASETS[dataset] ?? dataset;
  const rows: SweInstance[] = [];
  for (let offset = 0; ; offset += 100) {
    const url = `https://datasets-server.huggingface.co/rows?dataset=${encodeURIComponent(name)}&config=default&split=${split}&offset=${offset}&length=100`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`fetching ${name}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
    const body = (await res.json()) as { rows: { row: SweInstance }[]; num_rows_total: number };
    rows.push(...body.rows.map((r) => r.row));
    if (rows.length >= body.num_rows_total || body.rows.length === 0) break;
  }
  return rows;
}

/** Same naming as SWE-bench's published eval images (and mini-swe-agent). */
export function swebenchImage(inst: Pick<SweInstance, "instance_id" | "image_name">): string {
  return inst.image_name ?? `docker.io/swebench/sweb.eval.x86_64.${inst.instance_id.replace(/__/g, "_1776_")}:latest`.toLowerCase();
}

export function swebenchTask(inst: SweInstance): string {
  return `<issue>
${inst.problem_statement.trim()}
</issue>

The repository ${inst.repo} is checked out at /testbed. Make changes to non-test files so that the issue above is resolved.
Verify your fix (e.g. with a small reproduction script), and remove any scratch files you created before you finish.
Your changes are collected automatically with git when you end your turn.`;
}

/** Predictions already in a preds.jsonl, by instance id (the last line for an id wins). */
export function readPredictions(file: string): Map<string, SwePrediction> {
  const preds = new Map<string, SwePrediction>();
  if (!fs.existsSync(file)) return preds;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const p = JSON.parse(line) as SwePrediction;
    preds.set(p.instance_id, p);
  }
  return preds;
}

export async function runSwebench(instances: SweInstance[], opts: BenchOptions & { timeoutSec?: number }): Promise<TrialResult[]> {
  if (opts.models.length !== 1) throw new Error("swebench runs one model at a time (preds.jsonl holds one prediction per instance)");
  const spec = opts.models[0];
  const sandbox = opts.sandbox ?? dockerSandbox;
  const predsFile = path.join(opts.outDir, "preds.jsonl");
  const resultsFile = path.join(opts.outDir, "results.json");
  // Read before running anything, so a results.json this can't merge into stops the run instead of being lost.
  const earlier = readResultRows(resultsFile);
  const done = readPredictions(predsFile);
  const todo = instances.filter((i) => !done.has(i.instance_id));
  if (todo.length < instances.length) opts.log?.(`skipping ${instances.length - todo.length} instances already in preds.jsonl`);
  const results: TrialResult[] = [];

  await pool(todo, opts.concurrency ?? 1, async (inst) => {
    const dir = path.join(opts.outDir, "trajs", safeName(inst.instance_id));
    const r: TrialResult = {
      bench: "swebench",
      task: inst.instance_id,
      model: spec.model,
      effort: spec.effort,
      trial: 1,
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
    opts.log?.(`▶ ${inst.instance_id}`);
    let ex: ContainerExecutor | undefined;
    try {
      ex = await sandbox.start(checkImageRef(swebenchImage(inst)), { workdir: "/testbed" });
      const a = await attempt({
        label: inst.instance_id,
        dir,
        executor: ex,
        task: swebenchTask(inst),
        spec,
        maxTurns: opts.maxTurns,
        timeoutSec: opts.timeoutSec ?? 3600,
        client: opts.client,
        onEvent: opts.onEvent,
      });
      r.durationMs = a.durationMs;
      if (a.run)
        Object.assign(r, { stopReason: a.timedOut ? "interrupted" : a.run.stopReason, turns: a.run.turns, usage: a.run.usage, final: a.run.result });
      if (a.error) r.error = a.error;
      // Against the task's base commit, not HEAD, so work the agent committed is in the patch too.
      const diff = await ex.exec(
        `git -c core.fileMode=false add -A && git -c core.fileMode=false diff --cached --no-color ${shq(inst.base_commit)}`,
        { timeoutMs: 120_000 },
      );
      const patch = diff.exitCode === 0 ? diff.stdout : "";
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "model.patch"), patch);
      r.artifacts = [{ path: "model.patch", content: patch }];
      if (!patch.trim()) r.note = "empty patch";
      // Record even empty or errored attempts, so a resumed run skips them; delete the line to retry.
      const pred: SwePrediction = { instance_id: inst.instance_id, model_name_or_path: `pure-agent/${spec.model}`, model_patch: patch };
      fs.appendFileSync(predsFile, JSON.stringify(pred) + "\n");
    } catch (err) {
      r.error = [r.error, err instanceof Error ? err.message : String(err)].filter(Boolean).join("; ");
    } finally {
      await ex?.dispose();
    }
    writeJson(path.join(dir, "result.json"), { ...r, artifacts: undefined });
    results.push(r);
    opts.log?.(
      `${r.error ? "✗" : "✓"} ${inst.instance_id} · ${r.turns} turns · patch ${r.artifacts[0]?.content.length ?? 0} bytes${r.error ? ` — ${r.error}` : ""}`,
    );
  });

  // The earlier rows plus this run's, one per instance: a rerun instance replaces its old row in place.
  const rows = new Map<string, unknown>();
  for (const row of [...earlier, ...results.map((x) => ({ ...x, artifacts: undefined }))]) rows.set(row.task, row);
  writeJson(resultsFile, [...rows.values()]);
  return results;
}

/** The rows of an earlier run's results.json, which a resumed run keeps. */
function readResultRows(file: string): { task: string }[] {
  if (!fs.existsSync(file)) return [];
  let rows: unknown;
  try {
    rows = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    rows = undefined;
  }
  if (!Array.isArray(rows) || !rows.every((r) => typeof r?.task === "string"))
    throw new Error(`${file} is not a list of results; move it aside to start a fresh one`);
  return rows;
}

export function scoringHint(dataset: string, predsFile: string, runId: string): string {
  // sb-cli's subsets (sb_cli/config.py); Full has none, so it is scored with the local harness only.
  const sb = ({ verified: "swe-bench_verified", lite: "swe-bench_lite" } as Record<string, string>)[dataset];
  return [
    "Score the predictions with either:",
    sb ? `  sb-cli submit ${sb} test --predictions_path ${predsFile} --run_id ${runId}      # cloud (pip install sb-cli)` : "",
    `  python -m swebench.harness.run_evaluation --dataset_name ${SWEBENCH_DATASETS[dataset] ?? dataset} --predictions_path ${predsFile} --max_workers 8 --run_id ${runId}      # local docker`,
  ]
    .filter(Boolean)
    .join("\n");
}

#!/usr/bin/env node
// pure-bench — run Pure Agent on your own cases, SWE-bench, or Harbor-format tasks (DeepSWE).
import path from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_MODEL, type Effort } from "@pure-agent/core";
import { loadCases, runCases } from "./cases.js";
import type { BenchOptions, ModelSpec, TrialResult } from "./common.js";
import { dockerAvailable } from "./executors/docker.js";
import { loadHarborTasks, runHarbor } from "./harbor.js";
import { loadSwebench, runSwebench, scoringHint, SWEBENCH_DATASETS } from "./swebench.js";

const HELP = `pure-bench — measure what a model can really do, with nothing in the way

Usage:
  pure-bench cases <dir>            your own cases (a folder of cases, or one case)
  pure-bench swebench [subset]      SWE-bench: verified (default) | lite | full | <hf dataset>
  pure-bench harbor <dir>           Harbor-format tasks, e.g. a DeepSWE checkout

Options:
  -m, --model <list>       model[:effort], comma-separated (default: ${DEFAULT_MODEL}:high)
  -n, --trials <n>         runs per task and model (default: 1)
  -j, --concurrency <n>    trials in parallel (default: 1)
  -f, --filter <regex>     only tasks whose name/id matches
      --slice <a:b>        only tasks a..b (after filtering)
  -o, --out <dir>          output directory (default: runs/<bench>-<timestamp>)
      --max-turns <n>      max model turns per trial (default: 100)
      --pass-secret <name> let cases that ask for this env var have it (repeatable)
  -v, --verbose            print every tool call
  -h, --help

SWE-bench and Harbor need Docker; containers get none of your environment. Cases run in a fresh
temp directory on this machine unless case.toml sets an image. Their shell commands and graders
get your environment minus credential-like variables (API keys, tokens, passwords); a case that
needs one names it in case.toml ([environment] pass_secrets = ["GH_TOKEN"]) and gets it only if
you also pass --pass-secret GH_TOKEN.
Every trial calls the model and costs money.
Credentials: \`ant auth login\`, or set ANTHROPIC_API_KEY.`;

const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

function fail(msg: string): never {
  process.stderr.write(`pure-bench: ${msg}\n`);
  process.exit(2);
}

const { values: opt, positionals } = (() => {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        model: { type: "string", short: "m", default: `${DEFAULT_MODEL}:high` },
        trials: { type: "string", short: "n", default: "1" },
        concurrency: { type: "string", short: "j", default: "1" },
        filter: { type: "string", short: "f" },
        slice: { type: "string" },
        out: { type: "string", short: "o" },
        "max-turns": { type: "string", default: "100" },
        "pass-secret": { type: "string", multiple: true, default: [] },
        verbose: { type: "boolean", short: "v", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    fail((err as Error).message);
  }
})();

const [command, target] = positionals;
if (opt.help || !command) {
  console.log(HELP);
  process.exit(opt.help ? 0 : 2);
}

const int = (name: string, v: string) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) fail(`--${name} must be a positive integer`);
  return n;
};

const models: ModelSpec[] = opt.model.split(",").map((s) => {
  // The effort is whatever follows the last colon, so model ids may contain colons themselves.
  const at = s.trim().lastIndexOf(":");
  const [model, effort] = at < 0 ? [s.trim(), "high"] : [s.trim().slice(0, at), s.trim().slice(at + 1)];
  if (!model) fail(`empty model in --model "${opt.model}"`);
  if (!EFFORTS.includes(effort)) fail(`effort must be one of ${EFFORTS.join(", ")} (got "${effort}")`);
  return { model, effort: effort as Effort };
});
const filter = (() => {
  try {
    return opt.filter ? new RegExp(opt.filter) : undefined;
  } catch (err) {
    fail(`--filter: ${(err as Error).message}`);
  }
})();
const slice = <T>(xs: T[]): T[] => {
  if (!opt.slice) return xs;
  const [a, b] = opt.slice.split(":").map((x) => (x === "" ? undefined : Number(x)));
  return xs.slice(a, b);
};
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const outDir = path.resolve(opt.out ?? path.join("runs", `${command}-${stamp}`));

const options: BenchOptions = {
  models,
  trials: int("trials", opt.trials),
  concurrency: int("concurrency", opt.concurrency),
  maxTurns: int("max-turns", opt["max-turns"]),
  outDir,
  passSecrets: opt["pass-secret"],
  log: (line) => console.log(line),
  onEvent: opt.verbose
    ? (trial, env) => {
        if (env.event.type === "tool_call") console.log(`  [${trial}] ${env.event.name} ${JSON.stringify(env.event.input).slice(0, 140)}`);
      }
    : undefined,
};

function summarize(results: TrialResult[]) {
  const scored = results.filter((r) => r.score !== null);
  const mean = scored.length ? scored.reduce((s, r) => s + r.score!, 0) / scored.length : null;
  console.log(
    `\n${results.length} trials · ${results.filter((r) => r.error).length} errors${mean !== null ? ` · mean score ${(mean * 100).toFixed(1)}%` : ""}`,
  );
  console.log(`results: ${outDir}`);
}

async function needDocker() {
  if (!(await dockerAvailable())) fail("Docker is not available. Install Docker Desktop (or start the daemon) and retry.");
}

async function main() {
  switch (command) {
    case "cases": {
      if (!target) fail("usage: pure-bench cases <dir>");
      const cases = slice(loadCases(path.resolve(target), filter));
      if (!cases.length) fail(`no cases in ${target} (a case is a folder with instruction.md)`);
      if (cases.some((c) => c.image)) await needDocker();
      console.log(`${cases.length} cases × ${models.length} models × ${options.trials} trials → ${outDir}\n`);
      summarize(await runCases(cases, options));
      console.log(`report:  ${path.join(outDir, "report.html")}`);
      return;
    }
    case "swebench": {
      const subset = target ?? "verified";
      if (models.length !== 1) fail("swebench takes one model per run");
      await needDocker();
      console.log(`loading ${SWEBENCH_DATASETS[subset] ?? subset} …`);
      const all = await loadSwebench(subset);
      const instances = slice(filter ? all.filter((i) => filter.test(i.instance_id)) : all);
      console.log(`${instances.length} instances → ${outDir}\n`);
      summarize(await runSwebench(instances, options));
      console.log(`\n${scoringHint(subset, path.join(outDir, "preds.jsonl"), path.basename(outDir))}`);
      return;
    }
    case "harbor": {
      if (!target) fail("usage: pure-bench harbor <dir>");
      const tasks = slice(loadHarborTasks(path.resolve(target), filter));
      if (!tasks.length) fail(`no Harbor tasks in ${target} (a task is a folder with task.toml)`);
      await needDocker();
      console.log(`${tasks.length} tasks × ${models.length} models × ${options.trials} trials → ${outDir}\n`);
      summarize(await runHarbor(tasks, options));
      console.log(`report:  ${path.join(outDir, "report.html")}`);
      return;
    }
    default:
      fail(`unknown command "${command}" (cases, swebench, harbor)`);
  }
}

main().catch((err) => {
  console.error(`pure-bench: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

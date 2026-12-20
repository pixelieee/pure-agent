// Harbor-format tasks (the layout DeepSWE ships):
//   <task>/instruction.md, task.toml, environment/Dockerfile, tests/{Dockerfile,test.sh,...}
// The agent works in the task image at /app; afterwards its work is committed, the [[verifier.collect]]
// commands gather artifacts (e.g. /logs/artifacts/model.patch), and tests/test.sh runs in a fresh
// verifier container and writes /logs/verifier/reward.json.
import fs from "node:fs";
import path from "node:path";
import type { Provider } from "@pure-agent/core";
import { readPricing, recordRequests, writeAccounting, type TaskOutcome } from "./accounting.js";
import { attempt, pool, safeName, writeJson, zeroUsage, type BenchOptions, type TrialResult } from "./common.js";
import { checkImageRef, copyOutFile, dockerSandbox, shq, type ContainerExecutor, type Sandbox } from "./executors/docker.js";
import { renderReport } from "./report.js";
import { parseToml, type TomlTable } from "./toml.js";

export interface HarborTask {
  name: string;
  dir: string;
  instruction: string;
  image?: string;
  workdir: string;
  agentTimeoutSec: number;
  agentNetwork: "none" | "bridge";
  verifierTimeoutSec: number;
  verifierNetwork: "none" | "bridge";
  verifierSeparate: boolean;
  collect: { command: string; timeout_sec?: number }[];
  artifacts: string[];
}

const net = (mode: unknown): "none" | "bridge" => (mode === "no-network" ? "none" : "bridge");

export function loadHarborTask(dir: string): HarborTask {
  const t = parseToml(fs.readFileSync(path.join(dir, "task.toml"), "utf8"));
  const env = (t.environment ?? {}) as TomlTable;
  const agent = (t.agent ?? {}) as TomlTable;
  const verifier = (t.verifier ?? {}) as TomlTable;
  return {
    name: path.basename(dir),
    dir,
    instruction: fs.readFileSync(path.join(dir, "instruction.md"), "utf8").trim(),
    image: env.docker_image === undefined ? undefined : checkImageRef(env.docker_image as string),
    workdir: (env.workdir as string | undefined) ?? "/app",
    agentTimeoutSec: (agent.timeout_sec as number | undefined) ?? 3600,
    agentNetwork: net(agent.network_mode),
    verifierTimeoutSec: (verifier.timeout_sec as number | undefined) ?? 1800,
    verifierNetwork: net(verifier.network_mode),
    verifierSeparate: verifier.environment_mode === "separate",
    collect: (verifier.collect as { command: string; timeout_sec?: number }[] | undefined) ?? [],
    artifacts: (t.artifacts as string[] | undefined) ?? [],
  };
}

export function loadHarborTasks(root: string, filter?: RegExp): HarborTask[] {
  if (fs.existsSync(path.join(root, "task.toml"))) return [loadHarborTask(root)];
  const base = fs.existsSync(path.join(root, "tasks")) ? path.join(root, "tasks") : root;
  return fs
    .readdirSync(base, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(base, d.name, "task.toml")))
    .filter((d) => !filter || filter.test(d.name))
    .map((d) => loadHarborTask(path.join(base, d.name)))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * A task's reward as Harbor reads it (verifier/verifier.py): reward.json wins over reward.txt;
 * reward.json is a number or { name: number } (we score "reward", or the only entry); reward.txt
 * is one number. Harbor requires finite numbers but no range; pure-bench scores 0..1, so a reward
 * outside it is an error rather than a score of 200%.
 */
export function parseReward(file: "reward.json" | "reward.txt", raw: string): number {
  if (!raw.trim()) throw new Error(`${file} is empty`);
  let value: unknown;
  if (file === "reward.txt") value = Number(raw.trim());
  else {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error(`reward.json is not JSON: ${raw.trim().slice(0, 80)}`);
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const entries = Object.entries(value);
      value = "reward" in value ? (value as { reward: unknown }).reward : entries.length === 1 ? entries[0][1] : undefined;
      if (value === undefined) throw new Error(`reward.json has ${entries.length} rewards and none named "reward"`);
    }
  }
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Error(`${file}: reward ${JSON.stringify(value) ?? raw.trim().slice(0, 80)} is not a finite number`);
  if (value < 0 || value > 1) throw new Error(`${file}: reward ${value} is outside 0..1`);
  return value;
}

/** A container path segment as a file name every host accepts: no colons, no trailing dots, no device names. */
function hostSegment(seg: string): string {
  const s = safeName(seg).replace(/\.+$/, (dots) => "_".repeat(dots.length));
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s) ? `_${s}` : s;
}

/**
 * Where each artifact is kept under a trial's artifacts/ folder: the container layout mirrored
 * (/logs/artifacts/model.patch -> logs/artifacts/model.patch), so artifacts that share a file name
 * stay apart. Container paths are resolved against the workdir first, so ".." cannot leave the
 * folder; host paths are compared case-insensitively, as on Windows and macOS, and a clash gets a
 * numbered file name. Maps each distinct container path to a "/"-separated relative host path.
 */
export function artifactHostPaths(artifacts: string[], workdir: string): Map<string, string> {
  const out = new Map<string, string>();
  const taken = new Set<string>();
  for (const p of artifacts) {
    const container = path.posix.resolve(workdir, p);
    if (out.has(container)) continue;
    const dirs = container.split("/").filter(Boolean).map(hostSegment);
    const name = dirs.pop() ?? "_";
    let rel = [...dirs, name].join("/");
    for (let n = 2; taken.has(rel.toLowerCase()); n++) rel = [...dirs, `${n}-${name}`].join("/");
    taken.add(rel.toLowerCase());
    out.set(container, rel);
  }
  return out;
}

/** Build an image once per run, however many trials need it. */
function imageCache(sandbox: Sandbox) {
  const built = new Map<string, Promise<string>>();
  return (contextDir: string, tag: string) => {
    if (!built.has(tag))
      built.set(
        tag,
        sandbox.build(contextDir, tag).then(() => tag),
      );
    return built.get(tag)!;
  };
}

/** Run Harbor trials. Supplying a provider and price file also records costs in a fresh accounting directory. */
export async function runHarbor(
  tasks: HarborTask[],
  opts: BenchOptions & { accounting?: { provider: Provider; pricingFile: string } },
): Promise<TrialResult[]> {
  const accounting = path.join(opts.outDir, "accounting");
  const outcomes: TaskOutcome[] = [];
  if (opts.accounting) {
    const pricing = readPricing(opts.accounting.pricingFile);
    fs.mkdirSync(opts.outDir, { recursive: true });
    fs.mkdirSync(accounting);
    fs.writeFileSync(path.join(accounting, "log.jsonl"), "");
    writeJson(path.join(accounting, "pricing.json"), pricing);
  }
  const jobs = tasks.flatMap((task) =>
    opts.models.flatMap((model) => Array.from({ length: opts.trials ?? 1 }, (_, i) => ({ task, model, trial: i + 1 }))),
  );
  const results: TrialResult[] = [];
  const sandbox = opts.sandbox ?? dockerSandbox;
  const image = imageCache(sandbox);

  await pool(jobs, opts.concurrency ?? 1, async ({ task, model, trial }) => {
    const label = `${task.name} · ${model.model}/${model.effort} · #${trial}`;
    const dir = path.join(opts.outDir, "trials", safeName(task.name), safeName(`${model.model}-${model.effort}`), String(trial));
    const r: TrialResult = {
      bench: "harbor",
      task: task.name,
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
    opts.log?.(`▶ ${label}`);
    let start: number | undefined;
    let toolCalls = 0;
    let agentBox: ContainerExecutor | undefined;
    let verifierBox: ContainerExecutor | undefined;
    try {
      fs.mkdirSync(dir, { recursive: true });
      const envImage = task.image ?? (await image(path.join(task.dir, "environment"), `pure-bench-env-${safeName(task.name).toLowerCase()}`));
      const verifierImage = () => image(path.join(task.dir, "tests"), `pure-bench-verifier-${safeName(task.name).toLowerCase()}`);
      const readyVerifier = opts.accounting && task.verifierSeparate ? await verifierImage() : undefined;
      start = Date.now();
      agentBox = await sandbox.start(envImage, { workdir: task.workdir, network: task.agentNetwork });
      const a = await attempt({
        label,
        dir,
        executor: agentBox,
        task: task.instruction,
        spec: model,
        maxTurns: opts.maxTurns,
        timeoutSec: task.agentTimeoutSec,
        client: opts.client,
        provider: opts.accounting && recordRequests(opts.accounting.provider, accounting, label),
        onEvent: (trial, env) => {
          if (env.event.type === "tool_call") toolCalls++;
          opts.onEvent?.(trial, env);
        },
      });
      r.durationMs = a.durationMs;
      if (a.run)
        Object.assign(r, { stopReason: a.timedOut ? "interrupted" : a.run.stopReason, turns: a.run.turns, usage: a.run.usage, final: a.run.result });
      if (a.error) r.error = a.error;

      // Collect: commit whatever the agent left, then run the task's own collect commands.
      await agentBox.exec(
        `git config --global --add safe.directory ${shq(task.workdir)}; git add -A && git -c user.name=pure-agent -c user.email=agent@pure-agent.dev commit -qm "agent work" --no-verify || true`,
        { timeoutMs: 120_000 },
      );
      for (const c of task.collect) {
        const out = await agentBox.exec(c.command, { timeoutMs: (c.timeout_sec ?? 300) * 1000 });
        if (out.exitCode !== 0) r.note = [r.note, `collect failed: ${(out.stderr || out.stdout).trim().slice(-500)}`].filter(Boolean).join("; ");
      }
      const hostArtifacts = path.join(dir, "artifacts");
      const copied: [host: string, container: string][] = [];
      for (const [p, rel] of artifactHostPaths(task.artifacts, task.workdir)) {
        if (!(await agentBox.exists(p))) continue;
        const dest = path.join(hostArtifacts, ...rel.split("/"));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        try {
          await copyOutFile(agentBox, p, dest);
          r.artifacts.push({ path: rel, content: fs.readFileSync(dest, "utf8") });
          copied.push([dest, p]);
        } catch (err) {
          r.note = [r.note, `artifact ${(err as Error).message}`].filter(Boolean).join("; ");
        }
      }

      // Verify in a fresh container (or the agent's, when the task asks for a shared environment).
      let vbox = agentBox;
      if (task.verifierSeparate) {
        const tag = readyVerifier ?? (await verifierImage());
        verifierBox = vbox = await sandbox.start(tag, { workdir: task.workdir, network: task.verifierNetwork });
        // Each artifact from its own staged file, back at the path it came from.
        for (const [src, p] of copied) await vbox.copyIn(src, p);
      } else {
        await vbox.exec("rm -rf /tests"); // only the task's own tests, nothing the agent put there
        await vbox.copyIn(path.join(task.dir, "tests") + path.sep + ".", "/tests");
      }
      // Stop whatever the agent left running in a shared environment, so nothing writes a reward from
      // here on. kill -1 spares PID 1 (the container's sleep) and this shell itself.
      if (!task.verifierSeparate) await vbox.exec("kill -KILL -1 2>/dev/null; true", { timeoutMs: 30_000 });
      // A fresh /logs/verifier, so nothing the agent left there (in a shared environment) counts as a reward.
      const v = await vbox.exec("rm -rf /logs/verifier && mkdir -p /logs/verifier && bash /tests/test.sh", {
        timeoutMs: task.verifierTimeoutSec * 1000,
      });
      fs.writeFileSync(path.join(dir, "verifier.log"), v.stdout + v.stderr);
      const out = await vbox.exec(
        'cd /logs/verifier && for f in reward.json reward.txt; do if [ -f "$f" ]; then echo "$f"; cat "$f"; exit 0; fi; done; exit 3',
      );
      try {
        if (out.exitCode !== 0) throw new Error("no reward.json or reward.txt");
        const nl = out.stdout.indexOf("\n");
        const reward = parseReward(out.stdout.slice(0, nl) as "reward.json" | "reward.txt", out.stdout.slice(nl + 1));
        r.score = reward;
        r.passed = reward >= 1;
      } catch (err) {
        // Keep the agent's own error, if any, next to the verifier's.
        r.error = [r.error, `verifier: ${(err as Error).message}; see verifier.log`].filter(Boolean).join("; ");
      }
    } catch (err) {
      r.error = [r.error, err instanceof Error ? err.message : String(err)].filter(Boolean).join("; ");
    } finally {
      if (opts.accounting) {
        const passed = r.passed === true && !r.error && r.stopReason === "end_turn";
        const end = Date.now();
        outcomes.push({ task: label, start: start ?? end, end, passed, toolCalls });
      }
      await verifierBox?.dispose();
      await agentBox?.dispose();
    }
    writeJson(path.join(dir, "result.json"), { ...r, artifacts: r.artifacts.map((x) => x.path) });
    results.push(r);
    opts.log?.(`${r.error ? "✗" : r.passed ? "✓" : "·"} ${label}${r.score !== null ? ` reward ${r.score}` : ""}${r.error ? ` — ${r.error}` : ""}`);
  });

  results.sort((a, b) => a.task.localeCompare(b.task) || a.model.localeCompare(b.model) || a.trial - b.trial);
  writeJson(
    path.join(opts.outDir, "results.json"),
    results.map((x) => ({ ...x, artifacts: x.artifacts.map((y) => y.path) })),
  );
  fs.writeFileSync(path.join(opts.outDir, "report.html"), renderReport(results, path.resolve(opts.outDir)));
  if (opts.accounting) writeAccounting(accounting, outcomes);
  return results;
}

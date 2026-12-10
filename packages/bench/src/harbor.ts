// Harbor-format tasks (the layout DeepSWE ships):
//   <task>/instruction.md, task.toml, environment/Dockerfile, tests/{Dockerfile,test.sh,...}
// The agent works in the task image at /app; afterwards its work is committed, the [[verifier.collect]]
// commands gather artifacts (e.g. /logs/artifacts/model.patch), and tests/test.sh runs in a fresh
// verifier container and writes /logs/verifier/reward.json.
import fs from "node:fs";
import path from "node:path";
import { attempt, pool, safeName, writeJson, zeroUsage, type BenchOptions, type TrialResult } from "./common.js";
import { dockerSandbox, shq, type ContainerExecutor, type Sandbox } from "./executors/docker.js";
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
    image: env.docker_image as string | undefined,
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

/** Build an image once per run, however many trials need it. */
function imageCache(sandbox: Sandbox) {
  const built = new Map<string, Promise<string>>();
  return (contextDir: string, tag: string) => {
    if (!built.has(tag)) built.set(tag, sandbox.build(contextDir, tag).then(() => tag));
    return built.get(tag)!;
  };
}


export async function runHarbor(tasks: HarborTask[], opts: BenchOptions): Promise<TrialResult[]> {
  const jobs = tasks.flatMap((task) => opts.models.flatMap((model) => Array.from({ length: opts.trials ?? 1 }, (_, i) => ({ task, model, trial: i + 1 }))));
  const results: TrialResult[] = [];
  const sandbox = opts.sandbox ?? dockerSandbox;
  const image = imageCache(sandbox);

  await pool(jobs, opts.concurrency ?? 1, async ({ task, model, trial }) => {
    const label = `${task.name} · ${model.model}/${model.effort} · #${trial}`;
    const dir = path.join(opts.outDir, "trials", safeName(task.name), safeName(`${model.model}-${model.effort}`), String(trial));
    const r: TrialResult = {
      bench: "harbor", task: task.name, model: model.model, effort: model.effort, trial,
      stopReason: "error", turns: 0, usage: zeroUsage(), durationMs: 0, score: null, passed: null, final: "", dir, artifacts: [],
    };
    opts.log?.(`▶ ${label}`);
    let agentBox: ContainerExecutor | undefined;
    let verifierBox: ContainerExecutor | undefined;
    try {
      fs.mkdirSync(dir, { recursive: true });
      const envImage = task.image ?? (await image(path.join(task.dir, "environment"), `pure-bench-env-${safeName(task.name).toLowerCase()}`));
      agentBox = await sandbox.start(envImage, { workdir: task.workdir, network: task.agentNetwork });
      const a = await attempt({ label, dir, executor: agentBox, task: task.instruction, spec: model, maxTurns: opts.maxTurns, timeoutSec: task.agentTimeoutSec, client: opts.client, onEvent: opts.onEvent });
      r.durationMs = a.durationMs;
      if (a.run) Object.assign(r, { stopReason: a.timedOut ? "interrupted" : a.run.stopReason, turns: a.run.turns, usage: a.run.usage, final: a.run.result });
      if (a.error) r.error = a.error;

      // Collect: commit whatever the agent left, then run the task's own collect commands.
      await agentBox.exec(
        `git config --global --add safe.directory ${shq(task.workdir)}; git add -A && git -c user.name=pure-agent -c user.email=agent@pure-agent.dev commit -qm "agent work" --no-verify || true`,
        { timeoutMs: 120_000 },
      );
      for (const c of task.collect) {
        const out = await agentBox.exec(c.command, { timeoutMs: (c.timeout_sec ?? 300) * 1000 });
        if (out.exitCode !== 0) r.note = `collect failed: ${(out.stderr || out.stdout).trim().slice(-500)}`;
      }
      const hostArtifacts = path.join(dir, "artifacts");
      for (const p of task.artifacts) {
        if (!(await agentBox.exists(p))) continue;
        const dest = path.join(hostArtifacts, path.posix.basename(p));
        fs.mkdirSync(hostArtifacts, { recursive: true });
        await agentBox.copyOut(p, dest);
        r.artifacts.push({ path: path.posix.basename(p), content: fs.readFileSync(dest, "utf8") });
      }

      // Verify in a fresh container (or the agent's, when the task asks for a shared environment).
      let vbox = agentBox;
      if (task.verifierSeparate) {
        const tag = await image(path.join(task.dir, "tests"), `pure-bench-verifier-${safeName(task.name).toLowerCase()}`);
        verifierBox = vbox = await sandbox.start(tag, { workdir: task.workdir, network: task.verifierNetwork });
        for (const p of task.artifacts) {
          const src = path.join(hostArtifacts, path.posix.basename(p));
          if (fs.existsSync(src)) await vbox.copyIn(src, p);
        }
      } else {
        await vbox.copyIn(path.join(task.dir, "tests") + path.sep + ".", "/tests");
      }
      const v = await vbox.exec("mkdir -p /logs/verifier && bash /tests/test.sh", { timeoutMs: task.verifierTimeoutSec * 1000 });
      fs.writeFileSync(path.join(dir, "verifier.log"), v.stdout + v.stderr);
      const rewardJson = await vbox.exec("cat /logs/verifier/reward.json 2>/dev/null || cat /logs/verifier/reward.txt");
      const raw = rewardJson.stdout.trim();
      // An empty reward means the verifier never wrote one (Number("") would read it as 0).
      const reward = !raw ? NaN : raw.startsWith("{") ? Number((JSON.parse(raw) as { reward?: number }).reward) : Number(raw);
      if (!Number.isFinite(reward) || reward < 0) r.error = [r.error, `verifier crashed (reward=${raw || "missing"}); see verifier.log`].filter(Boolean).join("; ");
      else {
        r.score = reward;
        r.passed = reward >= 1;
      }
    } catch (err) {
      r.error = err instanceof Error ? err.message : String(err);
    } finally {
      await verifierBox?.dispose();
      await agentBox?.dispose();
    }
    writeJson(path.join(dir, "result.json"), { ...r, artifacts: r.artifacts.map((x) => x.path) });
    results.push(r);
    opts.log?.(`${r.error ? "✗" : r.passed ? "✓" : "·"} ${label}${r.score !== null ? ` reward ${r.score}` : ""}${r.error ? ` — ${r.error}` : ""}`);
  });

  results.sort((a, b) => a.task.localeCompare(b.task) || a.model.localeCompare(b.model) || a.trial - b.trial);
  writeJson(path.join(opts.outDir, "results.json"), results.map((x) => ({ ...x, artifacts: x.artifacts.map((y) => y.path) })));
  fs.writeFileSync(path.join(opts.outDir, "report.html"), renderReport(results, path.resolve(opts.outDir)));
  return results;
}

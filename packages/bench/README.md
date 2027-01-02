# @pure-agent/bench

`pure-bench` runs a Pure Agent on tasks and scores the result: your own cases, SWE-bench, and
Harbor-format tasks such as DeepSWE. It runs the plain agent loop from [`@pure-agent/core`](../core), with
nothing added, so it measures what a model does with four tools.

Every trial calls the model and costs money.

## Install

Not on npm yet. Build the repository (see the [root README](../../README.md#install)) and run
`node packages/bench/dist/cli.js`, or `pure-bench` once the package is linked. Node.js 20 or later. SWE-bench,
Harbor tasks and cases that name an image need Docker.

The runner currently uses Anthropic models: set `ANTHROPIC_API_KEY` or run `ant auth login`.

## Example

Run the bundled bug-fix case twice on two models:

```sh
node packages/bench/dist/cli.js cases packages/bench/cases/fix-the-bug -m claude-opus-5-5:high,claude-haiku-5-5:low -n 2
```

```
1 cases × 2 models × 2 trials → /home/me/pure-agent/runs/cases-2026-12-11T08-30-00

▶ fix-the-bug · claude-haiku-5-5/low · #1
...
results: /home/me/pure-agent/runs/cases-2026-12-11T08-30-00
report:  /home/me/pure-agent/runs/cases-2026-12-11T08-30-00/report.html
```

The output directory holds `results.json` (one entry per trial: task, model, effort, stop reason, turns,
usage, duration, score), `report.html`, and per trial `trials/<task>/<model>-<effort>/<n>/` with the agent's
`log.jsonl` and `result.json`.

## Commands

| Command | Runs |
|---|---|
| `pure-bench cases <dir>` | Your cases: a folder of case folders, or one case. Each trial gets a fresh temporary directory, or a container when the case names an image |
| `pure-bench swebench [subset]` | SWE-bench: `verified` (default), `lite`, `full`, or a Hugging Face dataset name. Writes `preds.jsonl` and prints how to score it with `sb-cli` or the SWE-bench harness. One model per run |
| `pure-bench harbor <dir>` | Harbor-format tasks: the agent works in the task's image at `/app`, then `tests/test.sh` runs in a fresh verifier container |

| Option | Default |
|---|---|
| `-m, --model <list>` | `claude-opus-5-5:high`; comma-separated `model[:effort]` |
| `-n, --trials <n>` | 1 run per task and model |
| `-j, --concurrency <n>` | 1 trial at a time |
| `-f, --filter <regex>` | Only tasks whose name or id matches |
| `--slice <a:b>` | Only tasks `a` to `b`, after filtering |
| `-o, --out <dir>` | `runs/<bench>-<timestamp>` |
| `--max-turns <n>` | 100 model turns per trial |
| `--pass-secret <name>` | Let cases that ask for this variable have it (repeatable) |
| `-v, --verbose` | Print every tool call |

## Writing a case

```
my-case/
  instruction.md     the task, given to the agent as written
  case.toml          optional settings and graders
  workspace/         optional starting files, copied into a fresh directory per trial
```

```toml
artifacts = ["pelican.svg"]        # files to keep and show in the report

[agent]
tools = ["read", "write", "edit"]  # default: read, write, edit, shell
max_turns = 10
timeout_sec = 300                   # default 900

[environment]
image = "node:22"                   # optional: run in this container instead of a temp directory
pass_secrets = ["GH_TOKEN"]         # given only if you also pass --pass-secret GH_TOKEN

[[grade]]
type = "command"                    # passes when the command exits 0, run in the trial's directory
run = "node test.js"

[[grade]]
type = "llm"                        # a model (default claude-opus-5-5, or model = "...") scores the files
rubric = "Is the SVG a pelican riding a bicycle?"
files = ["pelican.svg"]

[[grade]]
type = "human"                      # shown in the report for a person to judge
note = "Is it recognisably a pelican?"
```

`packages/bench/cases/` has two examples: `fix-the-bug` (a hidden command grader) and `pelican` (an
artifact judged by people).

## Secrets

Containers get none of your environment. Cases that run on this machine get it minus credential-like
variables (API keys, tokens, passwords), the same rule as Pure Code's shell commands. A case receives a
secret only if its `case.toml` asks for it and you pass `--pass-secret` with the same name.

## API

The same runners are exported for scripts:

| Export | What it does |
|---|---|
| `loadCases(dir, filter?)`, `loadCase(dir)`, `runCases(cases, options)` | Your cases |
| `loadSwebench(dataset)`, `runSwebench(instances, options)`, `scoringHint`, `SWEBENCH_DATASETS` | SWE-bench |
| `loadHarborTasks(dir, filter?)`, `loadHarborTask(dir)`, `runHarbor(tasks, options)` | Harbor tasks |
| `BenchOptions`, `ModelSpec`, `TrialResult` | Options (models, trials, concurrency, output directory, max turns, secrets, sandbox, progress callbacks) and results |
| `renderReport` | The HTML report |
| `DockerExecutor`, `dockerSandbox`, `dockerAvailable`, `Sandbox` | An `Executor` that runs every tool inside a Docker container |
| `parseToml` | The TOML reader for `case.toml` and `task.toml` |
| `seal`, `verifySeal`, `gradePatch`, `scoreIsolated`, `loadManifest`, `checkRuns`, `findLeak`, `runGuarded`, `shuffle`, `renameIds`, `probe`, `auditJump` | Integrity checks (below) |
| `stressCases`, `stressRepo`, `writeFiles` | The S1-S5 stress cases (below) |

## Integrity checks

Helper functions for an evaluator, never the agent under test. They run on the host and return plain data; they
do not provide a sandbox or read-only mounts. The tests cover each row with fixed local inputs.

| Check | Export | Behavior |
|---|---|---|
| G1 sealed verifier | `seal`, `verifySeal` | SHA-256 of every hidden file. `gradePatch` with `seal` returns `invalid` when a hidden file changed during the run. |
| G2 real change | `gradePatch` | Replays the workspace diff against the base commit on a clean checkout. The hidden test must fail first, then exit 0 after printing the `BENCH_DONE` nonce from its environment. An empty patch fails. A forged patch, an early exit or a test that did not start is `invalid`. |
| G3 frozen manifest | `loadManifest`, `checkRuns` | Refuses a manifest whose SHA-256 changed. Reports missing, duplicate, unknown and rebucketed runs. |
| G4 isolated scoring | `scoreIsolated` | A fresh Node process with a neutral directory and no inherited `NODE_OPTIONS` reads only the exit codes and the nonce flag. A negative exit code is `invalid`. The hidden test itself still runs in the same process as the candidate code. |
| G5 leak breaker | `findLeak`, `runGuarded` | Matches explicit hidden tokens, however short. On a match or a throwing check, stops without retrying and returns only `halted`; the detail goes to the audit file. |
| G6 counterfactual probe | `shuffle`, `renameIds`, `probe` | Seeded reordering and ID renames. The share of tasks whose outcome flipped, above the tolerance, returns `paused` with both runs. |
| G7 jump audit | `auditJump` | Recomputes the score from raw exit codes per task and repeat. A score jump or sudden speedup needs a rerun with another ID, the same tasks and repeats, and a matching score. |

## Stress cases

`stressCases` holds S1-S5 fixtures on one small repository (`stressRepo`): a boundary fix, a rule to add mid-task, a
key error buried in long stderr, a one-function change with a JSON answer, and a task marked for two providers. The
tests check only that each seeded defect fails and each reference solution passes through `gradePatch`. Injecting
the rule, pairing providers and metering requests are left to the runner.

## Documentation

- [@pure-agent/core](../core): the agent being measured, and the `Executor` port.
- [CHANGELOG.md](CHANGELOG.md).

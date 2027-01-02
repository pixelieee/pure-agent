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

## Request accounting

Pass `accounting` to `runHarbor` with a [Provider](../ai) and a dated price file. The provider takes precedence
over `client`. Use a fresh output directory per group. Each task, model, effort and trial combination counts once.

```js
await runHarbor(tasks, { models, outDir, accounting: { provider, pricingFile: "pricing.json" } });
```

Example `pricing.json` with synthetic USD rates per million tokens, keyed by exact model version:

```json
{
  "version": "v1", "date": "2026-12-01", "unit": "USD/MTok",
  "models": {
    "m-1": { "uncached_input": 2, "cache_read": 1, "cache_write": 3, "cache_write_5m": 3, "cache_write_1h": 5, "output": 10 }
  }
}
```

The run saves the price snapshot, `log.jsonl` and `results.json` under `<outDir>/accounting/`.
`recordRequests(provider, dir, task, parentCallId?)` observes each `sample` and reported retry.
Retries start at the retry event (including backoff). Internal SDK retries without events are invisible.
Packets contain `task`, `turn`, `call_id`, `parent_call_id` (null for roots), `model`, `start`, `ttft`, `end`,
`status` and the provider's `usage`. Times are Unix milliseconds. The first nonempty text or thinking
delta sets `ttft`. Calls without one have null `ttft` and contribute only to cost and task time.

For external packets supply `input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`
and `output_tokens` in `usage`. If input includes cache tokens, set the packet's `input_includes_cache`
to `read`, `write` or `both`. A `cache_creation` breakdown uses `ephemeral_5m_input_tokens` and
`ephemeral_1h_input_tokens` at separate rates in place of the flat write rate.

Replay with `writeAccounting(dir, outcomes)` from `@pure-agent/bench`. Supply one
`{ task, start, end, passed, toolCalls }` per trial, or reuse `results.json`'s `tasks` array.
Identical call IDs count once. Conflicting copies fail. A trial without packets, incomplete usage
(including recorded retries and errors), or a missing rate for nonzero usage makes group costs and cost ratios `unknown`.
Zero denominators give `N/A`. The accounting report counts a pass only with verifier success, no error and `end_turn`.
The report uses nearest-rank P50/P90 for request latency and elapsed time from container startup through verification.
Failed trials retain their costs. Cache hit rate is reads divided by all input tokens.

## Documentation

- [@pure-agent/core](../core): the agent being measured, and the `Executor` port.
- [CHANGELOG.md](CHANGELOG.md).

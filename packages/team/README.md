# @pure-agent/team

Common ways for several agents to work together on top of `@pure-agent/core`.

## Install

Not on npm yet. Build the repository (see the [root README](../../README.md#install)), then import
`@pure-agent/team` from inside the workspace. Node.js 20 or later.

## Example

The same agent on two tasks at once:

```ts
import { createProvider } from "@pure-agent/ai";
import { Agent, readOnlyTools } from "@pure-agent/core";
import { parallel } from "@pure-agent/team";

const agent = new Agent({ provider: createProvider("openai", process.env), model: "gpt-6.2-astra", effort: "low", tools: readOnlyTools });
const results = await parallel(agent, ["What is 6 times 7? Number only.", "What is 2 to the 10th? Number only."]);
for (const r of results) console.log(r.result);
```

```
42
1024
```

## API

| Function | What it does |
|---|---|
| `team(lead, members, overrides?)` | A fork of `lead` that has each member as a tool (`asTool`). The model decides whom to call; calls to read-only members in the same turn run in parallel |
| `parallel(agent, tasks, { signal?, onEvent?, maxConcurrent? })` | Each task in its own fork, at most `maxConcurrent` (4) at once. Results keep the task order. If one fails, the others are stopped before the error is thrown |
| `pipeline(steps, input, { signal?, onEvent? })` | Steps in sequence; each builds its task from the previous result. Stops after a step that did not end with `end_turn` |
| `race(agents, task, { signal?, onEvent?, maxConcurrent? })` | Several agents on one task, at most `maxConcurrent` (4) at once; the first to finish normally wins and the others are stopped. With more agents than that, the rest start only when one stops without winning; `Infinity` starts all. Returns `{ winner, result }` |
| `review(worker, reviewer, task, { rounds?, signal?, onEvent? })` | The worker does the task; the reviewer answers `APPROVED` or gives feedback; the worker addresses it, up to `rounds` (3) times. Returns `{ approved, rounds, result }` |
| `Member` | `{ name, description, agent }` for `team` |

Events of every agent go to `onEvent`, with paths such as `agent#2` or `lead/research#1` in the envelope's
`agent` field.

### A lead with members

```ts
import { Agent, readOnlyTools } from "@pure-agent/core";
import { team } from "@pure-agent/team";

const researcher = new Agent({ name: "research", tools: readOnlyTools, system: "Find facts in the code. Report file and line." });
const lead = team(new Agent(), [{ name: "research", description: "Answer a question about the code base.", agent: researcher }]);
const result = await lead.run("Where is the retry policy defined, and what are its limits?");
```

A member's `write` and `exec` calls pass the lead's permission gate as well as its own.

## Optional single-process coordination

```ts
import { EvidenceBoard, TeamSession } from "@pure-agent/team";

const board = new EvidenceBoard((ref) => records.get(ref)); // { command, output } from the host
const lease = board.claim("build", "worker", 60_000);
if (lease) {
  const member = new TeamSession(options, budget);
  const run = member.stream("Check the build");
  member.notice("The dependency is ready.");
  for await (const envelope of run) record(envelope);
  if ((await run.settled).status === "completed") board.submit(lease, evidence);
  const next = await member.retire({ board, lease, savePatch, archive, goal });
  if (next) await next.session.stream(JSON.stringify(next.input)).result;
}
```

`notice(text)` queues context until a tool returns or is refused. At settlement, pending notices go to the next run.
`settled` resolves once per run with `completed` for a normal end, `cancelled` for interruption, or `failed`
otherwise. Provider errors still reject `result`.

`claim(task, holder, ttlMs)` returns a lease or `undefined` while occupied. Pass the same live handle to
`submit` or `release`. A lease cannot prevent duplicate external effects. Only `{ ref, command, excerpt }`
matching the host record is accepted. `board.evidence(task)` checks the originals again.

`retire` waits for settlement. The host's `savePatch()` returns a snapshot ID after verifying the save.
`archive(log, snapshot, refs, undelivered)` receives outstanding notices separately. It must preserve the
workspace and reject on failure. Successful archival retires the session even if another worker claimed the task.
With a goal and positive `budget.remaining`, the new session receives only the goal, snapshot ID and evidence references.
The host must debit and enforce the shared budget. Each replacement starts its own turn count for `maxTurns`.

## Documentation

- [@pure-agent/core](../core): `Agent`, `fork`, `asTool`.
- [ARCHITECTURE.md](../../ARCHITECTURE.md).
- [CHANGELOG.md](CHANGELOG.md).

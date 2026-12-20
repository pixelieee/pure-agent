// @pure-agent/team — team topologies and optional single-process coordination.
import type { Agent, AgentOptions, Content, Envelope, RunResult } from "@pure-agent/core";

export { EvidenceBoard, type Evidence, type Lease } from "./board.js";
export { TeamSession, type Settled } from "./session.js";

type OnEvent = (env: Envelope) => void;

export interface Member {
  name: string;
  description: string;
  agent: Agent;
}

/**
 * Lead + members: the lead gets each member as a tool (`asTool`). The model decides whom to call,
 * and calls to read-only members in the same turn run in parallel (a swarm).
 */
export function team(lead: Agent, members: Member[], overrides: AgentOptions = {}): Agent {
  return lead.fork({
    ...overrides,
    tools: [...(overrides.tools ?? lead.tools), ...members.map((m) => m.agent.asTool({ name: m.name, description: m.description }))],
  });
}

/** Abort `ctrl` when `signal` aborts, including if it already has. Returns a function that detaches. */
function follow(ctrl: AbortController, signal?: AbortSignal): () => void {
  if (!signal) return () => {};
  const onAbort = () => ctrl.abort();
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

/**
 * The same agent on many tasks at once, each in its own fork. Results keep the task order.
 * If one fails, the others are stopped before the error is returned.
 */
export async function parallel(agent: Agent, tasks: Content[], opts: { signal?: AbortSignal; onEvent?: OnEvent } = {}): Promise<RunResult[]> {
  const ctrl = new AbortController();
  const detach = follow(ctrl, opts.signal);
  const runs = tasks.map((task, i) => agent.fork().run(task, { onEvent: opts.onEvent, signal: ctrl.signal, path: `${agent.name}#${i + 1}` }));
  try {
    return await Promise.all(runs);
  } catch (err) {
    ctrl.abort();
    await Promise.allSettled(runs);
    throw err;
  } finally {
    detach();
  }
}

/**
 * Steps in sequence; each step builds its task from the previous result. Stops after a step that
 * didn't finish normally (max turns, refusal, interrupt), so check the last result's stopReason.
 */
export async function pipeline(
  steps: { agent: Agent; task: (previous: string) => Content }[],
  input: string,
  opts: { signal?: AbortSignal; onEvent?: OnEvent } = {},
): Promise<RunResult[]> {
  const results: RunResult[] = [];
  let previous = input;
  for (const [i, step] of steps.entries()) {
    const r = await step.agent.fork().run(step.task(previous), { ...opts, path: `${step.agent.name}#${i + 1}` });
    results.push(r);
    if (r.stopReason !== "end_turn") break;
    previous = r.result;
  }
  return results;
}

/**
 * Several agents on the same task; the first to finish normally wins and the rest are stopped.
 * Returns once the stopped runs have settled, so a tool or gate that ignores the abort signal
 * delays the return.
 */
export async function race(
  agents: Agent[],
  task: Content,
  opts: { signal?: AbortSignal; onEvent?: OnEvent } = {},
): Promise<{ winner: number; result: RunResult }> {
  const ctrl = new AbortController();
  const detach = follow(ctrl, opts.signal);
  const runs = agents.map((a, i) =>
    a
      .fork()
      .run(task, { signal: ctrl.signal, onEvent: opts.onEvent, path: `${a.name}#${i + 1}` })
      .then((result) => {
        if (result.stopReason !== "end_turn") throw new Error(`agent ${i} stopped: ${result.stopReason}`);
        return { winner: i, result };
      }),
  );
  try {
    return await Promise.any(runs);
  } finally {
    // Stop the others and wait for them, so none of their events arrive after race returns.
    ctrl.abort();
    await Promise.allSettled(runs);
    detach();
  }
}

/**
 * Worker/reviewer loop: the worker does the task, the reviewer answers "APPROVED" or gives feedback,
 * and the worker (same conversation) addresses it, up to `rounds` times.
 */
export async function review(
  worker: Agent,
  reviewer: Agent,
  task: string,
  opts: { rounds?: number; signal?: AbortSignal; onEvent?: OnEvent } = {},
): Promise<{ approved: boolean; rounds: number; result: RunResult }> {
  const w = worker.fork();
  let result = await w.run(task, { signal: opts.signal, onEvent: opts.onEvent, path: `${worker.name}` });
  for (let round = 1; round <= (opts.rounds ?? 3); round++) {
    const verdict = await reviewer
      .fork()
      .run(
        `Review this work. If it fully meets the task, reply with exactly APPROVED. Otherwise give specific, actionable feedback.\n\n<task>\n${task}\n</task>\n\n<report>\n${result.result}\n</report>`,
        { signal: opts.signal, onEvent: opts.onEvent, path: `${reviewer.name}#${round}` },
      );
    if (verdict.result.trim() === "APPROVED") return { approved: true, rounds: round, result };
    result = await w.run(`A reviewer said:\n\n${verdict.result}\n\nAddress this.`, {
      signal: opts.signal,
      onEvent: opts.onEvent,
      path: `${worker.name}`,
    });
  }
  return { approved: false, rounds: opts.rounds ?? 3, result };
}

import fs from "node:fs";
import path from "node:path";
import {
  Agent,
  toJSONL,
  type AgentOptions,
  type Effort,
  type Envelope,
  type Executor,
  type StopReason,
  type Tool,
  type Usage,
} from "@pure-agent/core";
import type { Sandbox } from "./executors/docker.js";

/** The model client the agent uses. Tests pass a scripted fake; unset, the agent makes its own. */
export type Client = NonNullable<AgentOptions["client"]>;

export interface ModelSpec {
  model: string;
  effort: Effort;
}

export interface BenchOptions {
  /** Every task runs once per model spec (and per trial). */
  models: ModelSpec[];
  trials?: number;
  /** Trials running at the same time. Default 1. */
  concurrency?: number;
  outDir: string;
  maxTurns?: number;
  client?: Client;
  /** Credential-like env vars a case may receive when its case.toml asks for them (pass_secrets). Default none. */
  passSecrets?: string[];
  /** Where containers come from (SWE-bench, Harbor, cases with an image). Default: Docker. */
  sandbox?: Sandbox;
  /** Progress lines for a terminal. */
  log?: (line: string) => void;
  /** Every agent event, labelled with its trial. */
  onEvent?: (trial: string, env: Envelope) => void;
}

export interface Artifact {
  path: string;
  content: string;
}

export interface TrialResult {
  bench: "cases" | "swebench" | "harbor";
  task: string;
  model: string;
  effort: Effort;
  trial: number;
  stopReason: StopReason | "error";
  error?: string;
  turns: number;
  usage: Usage;
  durationMs: number;
  /** 0..1, or null when ungraded (human review, or scored elsewhere). */
  score: number | null;
  passed: boolean | null;
  note?: string;
  final: string;
  /** Output directory of this trial (log.jsonl, artifacts). */
  dir: string;
  artifacts: Artifact[];
}

export const safeName = (s: string) => s.replace(/[^a-zA-Z0-9._-]+/g, "_");

export function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

export function describeError(err: unknown): string {
  // SDK API errors carry an HTTP status; checked by shape so this package needs no SDK import.
  const status = (err as { status?: unknown } | null)?.status;
  const message = err instanceof Error ? err.message : String(err);
  return typeof status === "number" ? `API error ${status}: ${message}` : message;
}

/** Run fn over items with at most n in flight. */
export async function pool<T>(items: T[], n: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
}

/** One agent attempt on one task, with a wall-clock limit. Always writes dir/log.jsonl. */
export async function attempt(o: {
  label: string;
  dir: string;
  executor: Executor;
  task: string;
  spec: ModelSpec;
  tools?: Tool[];
  maxTurns?: number;
  timeoutSec?: number;
  client?: Client;
  provider?: AgentOptions["provider"];
  onEvent?: (trial: string, env: Envelope) => void;
}) {
  fs.mkdirSync(o.dir, { recursive: true });
  const agent = new Agent({
    model: o.spec.model,
    effort: o.spec.effort,
    executor: o.executor,
    tools: o.tools,
    maxTurns: o.maxTurns,
    client: o.client,
    provider: o.provider,
  });
  const signal = o.timeoutSec ? AbortSignal.timeout(o.timeoutSec * 1000) : undefined;
  const t0 = Date.now();
  try {
    const run = await agent.run(o.task, { signal, onEvent: o.onEvent && ((env) => o.onEvent!(o.label, env)) });
    return { run, durationMs: Date.now() - t0, timedOut: signal?.aborted ?? false };
  } catch (err) {
    return { error: describeError(err), durationMs: Date.now() - t0, timedOut: false };
  } finally {
    fs.writeFileSync(path.join(o.dir, "log.jsonl"), toJSONL(agent.log));
  }
}

export const zeroUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });

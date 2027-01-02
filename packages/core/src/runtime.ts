// One run (or one compact() call) while it goes on: what its parts share. The agent makes it, the loop and the tools
// use it, and inputs from outside (a steer, an approval, an answer) find what waits for them here.
import { checkAnswer } from "./ask.js";
import { steered, type Background } from "./background.js";
import type { CallIds, UsedCallIds } from "./call-ids.js";
import type { DispatchOptions, HookInput, HookOutcome } from "./hooks.js";
import type { StreamOptions } from "./options.js";
import type { Nesting } from "./sub-agent.js";
import type { AgentEvent, Answer, Content, Envelope, Input, LogEvent, RunResult } from "./types.js";

/** What a run is made with. */
interface RunSetup extends Nesting {
  path: string;
  /** Run by asTool() for a caller: no session or prompt hooks. */
  nested: boolean;
  signal: AbortSignal;
  /** What its calls are called in events, inputs, gates and hooks. */
  ids: CallIds;
  /** The ids that calls of its conversation have had. */
  usedIds: UsedCallIds;
  /** Send an event out, without logging it. */
  emit(event: AgentEvent): void;
  /** Send out an event of a sub-agent. */
  forward(env: Envelope): void;
  /** Add an event to the log and to the conversation, and send it out. */
  record(event: LogEvent): void;
  /** Run the hooks for an event, or in a replay apply what they did then. The caller records the outcome. */
  fire(input: Omit<HookInput, "agent" | "cwd">, opts: DispatchOptions): Promise<HookOutcome>;
  /** The background work this run answers for: the top level's, and none in a replay. */
  background(): Background | undefined;
  /** What the app does before tools run (see StreamOptions). */
  beforeTools?: StreamOptions["beforeTools"];
}

/** The state of a run. */
export interface Runtime extends RunSetup {
  steers: { content: Content; by?: string }[];
  /** Ends the wait for background work, when a steer comes in. */
  wake?: () => void;
  approvals: Map<string, (decision: { allow: boolean; reason?: string }) => void>;
  /** Questions waiting for an `answer` input: how many were asked, and where the answer goes. */
  questions: Map<string, { count: number; resolve: (answer: Answer) => void }>;
  children: Set<(input: Input) => void>;
  /** Sub-agents this run started, for its result. */
  childRuns: NonNullable<RunResult["children"]>;
  /** The text of the answer that is coming in, or of the last one. */
  saying: string;
  /** The run is in its last model turn, and takes no more messages. */
  lastTurn?: boolean;
  /** The run's timeout went off (it aborted the signal). */
  timedOut?: boolean;
  /** It was interrupted with `keep`. */
  keep?: boolean;
  /** Calls the permission check denied in this run, for its result. */
  denied: { id: string; name: string }[];
}

/** A run that nothing has come into yet. */
export function newRuntime(setup: RunSetup): Runtime {
  return { ...setup, steers: [], approvals: new Map(), questions: new Map(), children: new Set(), childRuns: [], saying: "", denied: [] };
}

/** Hand an input to what waits for it: the next turn, a question, an approval, or else the sub-agents. */
export function deliver(input: Input, rt: Runtime): void {
  if (input.type === "steer") {
    rt.steers.push({ content: input.content, ...(input.by === undefined ? {} : { by: input.by }) });
    if (!rt.lastTurn) steered(rt);
    rt.wake?.();
  } else if (input.type === "answer" && rt.questions.has(input.id)) {
    const q = rt.questions.get(input.id)!;
    q.resolve(checkAnswer(input, q.count));
  }
  // Only a literal `true` approves: inputs can come from JSON, where "false" is truthy.
  else if (input.type === "approve" && rt.approvals.has(input.id))
    rt.approvals.get(input.id)!({ allow: input.allow === true, ...(typeof input.reason === "string" ? { reason: input.reason } : {}) });
  else for (const child of rt.children) child(input); // approval for a nested agent
}

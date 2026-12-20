// Tool-boundary notices and handoff for a single team slot.
import { Agent, type AgentOptions, type Content, type Hook, type LogEvent, type Run } from "@pure-agent/core";
import type { EvidenceBoard, Lease } from "./board.js";

/** The final outcome of one run, including all retries and compactions. */
export type Settled = { type: "settled"; status: "completed" | "failed" | "cancelled" };

/** An opt-in session. The host charges the same budget across replacements. */
export class TeamSession {
  private agent: Agent;
  private pending: string[] = [];
  private settled?: Promise<Settled>;
  private retiring = false;

  constructor(
    private options: AgentOptions,
    readonly budget: { remaining: number },
  ) {
    const flush: Hook["run"] = ({ agent, refused }) => {
      if (agent !== this.agent.name || refused) return;
      for (const text of this.pending.splice(0)) this.agent.notice(text, "team");
    };
    this.agent = new Agent({
      ...options,
      hooks: [...(options.hooks ?? []), { event: "PostToolUse", run: flush }, { event: "PostToolUseFailure", run: flush }],
    });
  }

  /** A copy of this session's conversation. */
  get history() {
    return this.agent.history;
  }

  /** Queue context for the next tool return without interrupting a call. */
  notice(text: string): void {
    if (!text.trim()) throw new TypeError("Empty notice.");
    this.pending.push(text);
  }

  /** Keep the core stream and result, including errors. Only the run result settles the turn. */
  stream(input: Content, signal?: AbortSignal): Run & { settled: Promise<Settled> } {
    if (this.retiring) throw new Error("Session is retiring.");
    const run = this.agent.stream(input, { signal });
    this.settled = run.result.then<Settled, Settled>(
      ({ stopReason }) => ({
        type: "settled",
        status: stopReason === "end_turn" ? "completed" : stopReason === "interrupted" ? "cancelled" : "failed",
      }),
      () => ({ type: "settled", status: signal?.aborted ? "cancelled" : "failed" }),
    );
    return { ...run, settled: this.settled };
  }

  /** Archive a saved snapshot and release the claim. A remaining goal gets a fresh session and its first input. */
  async retire(opts: {
    board: EvidenceBoard;
    lease: Lease;
    savePatch(): Promise<string | undefined>;
    archive(log: LogEvent[], snapshot: string, refs: string[]): Promise<void>;
    goal?: string;
  }): Promise<{ session: TeamSession; input: { goal: string; snapshot: string; refs: string[] } } | undefined> {
    if (!this.settled || this.retiring) throw new Error("Expected a current run to retire.");
    this.retiring = true;
    try {
      await this.settled;
      const { board, lease, goal } = opts;
      board.check(lease);
      const snapshot = await opts.savePatch();
      if (!snapshot?.trim()) throw new Error("Patch was not saved.");
      const refs = board.evidence(lease.task).map((e) => e.ref);
      board.check(lease);
      await opts.archive(this.agent.log, snapshot, refs.slice());
      const session =
        goal && this.budget.remaining > 0 ? new TeamSession({ ...this.options, log: undefined, replay: undefined }, this.budget) : undefined;
      board.release(lease);
      if (session && goal) return { session, input: { goal, snapshot, refs } };
    } catch (error) {
      this.retiring = false;
      throw error;
    }
  }
}

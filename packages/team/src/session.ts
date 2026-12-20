// Tool-boundary notices and handoff for a single team slot.
import { Agent, type AgentOptions, type Content, type Hook, type LogEvent, type Run } from "@pure-agent/core";
import type { EvidenceBoard, Lease } from "./board.js";

/** The final outcome of one run, including all retries and compactions. */
export type Settled = { type: "settled"; status: "completed" | "failed" | "cancelled" };

/** An opt-in session. The host charges the same budget across replacements. */
export class TeamSession {
  private agent: Agent;
  private notices: string[] = [];
  private queued = 0;
  private settled?: Promise<Settled>;
  private retiring = false;

  constructor(
    private options: AgentOptions,
    readonly budget: { remaining: number },
  ) {
    const flush: Hook["run"] = ({ agent }) => {
      if (agent === this.agent.name) this.drain();
    };
    this.agent = new Agent({
      ...options,
      hooks: [...(options.hooks ?? []), { event: "PostToolUse", run: flush }, { event: "PostToolUseFailure", run: flush }],
    });
  }

  private drain() {
    for (const text of this.notices.slice(this.queued)) this.agent.notice(text, "team");
    this.queued = this.notices.length;
  }

  /** A copy of this session's conversation. */
  get history() {
    return this.agent.history;
  }

  /** Queue context for the next tool return without interrupting a call. */
  notice(text: string): void {
    if (!text.trim()) throw new TypeError("Empty notice.");
    if (this.retiring) throw new Error("Session is retiring.");
    this.notices.push(text);
  }

  /** Keep the core stream and result, including errors. Only the run result settles the turn. */
  stream(input: Content, signal?: AbortSignal): Run & { settled: Promise<Settled> } {
    if (this.retiring) throw new Error("Session is retiring.");
    const run = this.agent.stream(input, { signal });
    this.settled = run.result
      .finally(() => this.drain())
      .then<Settled, Settled>(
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
    archive(log: LogEvent[], snapshot: string, refs: string[], undelivered: string[]): Promise<void>;
    goal?: string;
  }): Promise<{ session: TeamSession; input: { goal: string; snapshot: string; refs: string[] } } | undefined> {
    if (!this.settled || this.retiring) throw new Error("Expected a current run to retire.");
    this.retiring = true;
    const { board, lease, goal } = opts;
    let snapshot: string | undefined;
    let refs: string[];
    try {
      await this.settled;
      board.check(lease);
      snapshot = await opts.savePatch();
      if (!snapshot?.trim()) throw new Error("Patch was not saved.");
      refs = board.evidence(lease.task).map((e) => e.ref);
      const log = this.agent.log;
      const delivered = log.slice(this.options.log?.length ?? 0).filter((e) => e.type === "notice" && e.source === "team").length;
      board.check(lease);
      await opts.archive(log, snapshot, refs.slice(), this.notices.slice(delivered));
    } catch (error) {
      this.retiring = false;
      throw error;
    }
    board.releaseAfterArchive(lease);
    if (goal && this.budget.remaining > 0) {
      const session = new TeamSession({ ...this.options, log: undefined, replay: undefined }, this.budget);
      return { session, input: { goal, snapshot, refs } };
    }
  }
}

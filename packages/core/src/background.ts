// Work that goes on outside a run's own turns (AgentOptions.background): workers in other processes, a long build.
// The run takes in its reports before each model turn, and does not end while some of it is still going.
import type { RunResult } from "./types.js";

/** What came in from background work since it was last asked for. */
export interface BackgroundReport {
  /** For the model, added before its next turn as a notice. */
  content: string;
  /** The notice's source. */
  source?: string;
  /** Agents that ended, each with its own usage: added to the run's result as its sub-agents are. */
  children?: NonNullable<RunResult["children"]>;
}

export interface Background {
  /** What came in since the last call, or undefined. Asked before each model turn; what it returns is delivered. */
  take(): BackgroundReport | undefined;
  /**
   * Asked when the model ends its turn. True: take() has something, now or once the promise settles. False: nothing
   * is going on any more, so the run may end. `signal` aborts when the run is interrupted or the user steers it:
   * settle then, with either answer, and keep what has not been taken.
   */
  wait(signal: AbortSignal): Promise<boolean>;
  /**
   * The run is ending, for whatever reason: stop what is still going, since nothing would take it in, and settle once
   * it has stopped. The run's result waits for this, up to 10 seconds, and counts the reports that are left; the model
   * gets them in the next run. The run has its outcome by then, so an error thrown here is dropped: say what the user
   * must know in a report.
   */
  stop(): Promise<void>;
}

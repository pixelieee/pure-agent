// Messages that --rpc answers before the task gets them (`aside` with `steer`). The answer takes seconds, and the task may
// have ended, been stopped, or be another conversation's by then: this decides whether a message still goes to it.
import type { ContentBlock } from "@pure-agent/ai";

/** Hand a message on, once. Resolves when it is this message's turn: false when it no longer counts. */
export type HandOn = (message: ContentBlock[]) => Promise<boolean>;

/** The messages on their way to the task. They get there in the order in which they were sent, not answered. */
export class LateMessages {
  private last: Promise<unknown> = Promise.resolve();
  /** Counts what makes the messages before it void. */
  private era = 0;
  private readonly give: (message: ContentBlock[]) => boolean;

  /** `give` passes a message to the task, or starts one with it; false when it can do neither. */
  constructor(give: (message: ContentBlock[]) => boolean) {
    this.give = give;
  }

  /** Take a place in the order for a message sent now. Its function must be called: the messages after it wait for it. */
  hold(): HandOn {
    const { era, last } = this;
    let done!: () => void;
    this.last = new Promise<void>((resolve) => (done = resolve));
    return async (message) => {
      await last;
      try {
        return era === this.era && this.give(message);
      } finally {
        done();
      }
    };
  }

  /** The user stopped the work or left the conversation: what was sent before goes to no task. */
  drop(): void {
    this.era++;
  }
}

// Messages that --rpc answers before the task gets them (`aside` with `steer`). The answer takes seconds, and the task may
// have ended, been stopped, or be another conversation's by then: this decides whether a message still goes to it.
import type { ContentBlock } from "@pure-agent/ai";
import type { AsideResult } from "@pure-agent/core";

/** How long an answer may take. The message then goes to the task without one, as do those that wait behind it. */
export const ANSWER_LIMIT_MS = 30_000;

/** What was said to a message at once; `text` is empty when nothing was. */
export type Answer = Pick<AsideResult, "text" | "tools">;

/** What became of a message: its answer or why there is none, and whether it went to a task. */
export type Passed = ({ answer: Answer } | { error: string }) & { steered: boolean };

/** The messages sent between two drops. */
interface Era {
  /** Settles once the message sent last had its turn. */
  last: Promise<unknown>;
  /** Settles when they no longer count. */
  over: Promise<void>;
  end: () => void;
  /** How many have not had their turn yet. */
  waiting: number;
}

function newEra(): Era {
  let end!: () => void;
  const over = new Promise<void>((resolve) => (end = resolve));
  return { last: Promise.resolve(), over, end, waiting: 0 };
}

/** What `ask` gives, or an error after `ms`; its signal is aborted then. */
async function within<T>(ms: number, ask: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`no answer within ${ms / 1000} seconds`));
      ctrl.abort();
    }, ms);
  });
  try {
    return await Promise.race([ask(ctrl.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The messages on their way to the task. They get there in the order in which they were sent, not answered. */
export class LateMessages {
  private era = newEra();
  private readonly give: (message: ContentBlock[]) => boolean;
  private readonly limit: number;

  /** `give` passes a message to the task, or starts one with it; false when it can do neither. */
  constructor(give: (message: ContentBlock[]) => boolean, limit = ANSWER_LIMIT_MS) {
    this.give = give;
    this.limit = limit;
  }

  /**
   * Have a message answered by `ask`, which returns the message for the task too, and hand it on after those sent before
   * it. When `ask` fails or takes too long, `plain` goes on: the message as it was sent. Never throws.
   */
  async pass(plain: ContentBlock[], ask: (signal: AbortSignal) => Promise<{ answer: Answer; message: ContentBlock[] }>): Promise<Passed> {
    const { era } = this;
    era.waiting++;
    const before = era.last;
    let done!: () => void;
    era.last = new Promise<void>((resolve) => (done = resolve));
    let said: { answer: Answer } | { error: string };
    let message = plain;
    try {
      const r = await within(this.limit, ask);
      [said, message] = [{ answer: r.answer }, r.message];
    } catch (err) {
      said = { error: err instanceof Error ? err.message : String(err) };
    }
    await Promise.race([before, era.over]);
    const steered = era === this.era && this.give(message);
    era.waiting--;
    done();
    return { ...said, steered };
  }

  /** Whether a message is still on its way: it may start a task at any time. */
  get waiting(): boolean {
    return this.era.waiting > 0;
  }

  /** The user stopped the work or left the conversation: what was sent before goes to no task. */
  drop(): void {
    this.era.end();
    this.era = newEra();
  }
}

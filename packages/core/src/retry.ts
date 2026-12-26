// Sending a turn again after a transient model failure (`retryable`: the stream broke off or stalled, nothing came back).
//
// Two layers retry, each its own part of a turn. Until a response is accepted it is the provider (send() in
// @pure-agent/ai's http.ts, or the Anthropic SDK). From then on it is this one. An error says how often the provider has
// already sent the request again (`retries`, `timeouts`), and that comes off the retries here. So one lasting failure
// takes 11 requests at most by default. Where failures alternate, the last request may still use its own ten. The Anthropic SDK
// does not say how often it retried (twice at most, by default), so those are not counted.

/** Retries of one turn, the provider's included. With the waits below, an endpoint that fails at once is given about a minute. */
const MAX_RETRIES = 10;
/** Retries after a timeout: each of those has already waited minutes for the endpoint to say something. */
const MAX_TIMEOUT_RETRIES = 2;
const BASE_MS = 500;
const MAX_MS = 10_000;

/** The error codes of a request or a stream that went quiet (see http.ts in @pure-agent/ai). */
const TIMEOUTS = new Set(["ANSWER_TIMEOUT", "STREAM_STALLED"]);

/** The retries of one model turn. Make a new one once the turn has an answer. */
export class TurnRetries {
  private count = 0;
  private timeouts = 0;

  /** Milliseconds to wait before sending the turn again, or undefined to give up. */
  next(err: unknown): number | undefined {
    type Failure = { retryable?: boolean; code?: string; retries?: number; timeouts?: number };
    const { retryable, code, retries = 0, timeouts = 0 } = (err ?? {}) as Failure;
    this.count += retries;
    this.timeouts += timeouts;
    if (TIMEOUTS.has(code ?? "")) this.timeouts++;
    if (!retryable || this.count >= MAX_RETRIES || this.timeouts > MAX_TIMEOUT_RETRIES) return undefined;
    // Jittered, so parallel agents cut off together do not come back together.
    return Math.min(MAX_MS, BASE_MS * 2 ** this.count++) * (0.5 + Math.random() / 2);
  }
}

/** Wait `ms`, or until the signal aborts. Never rejects: the caller checks the signal. */
export const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

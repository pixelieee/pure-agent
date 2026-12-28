// Whoever waits for something to happen in a swarm, such as the lead's run for a report.

export class Wakeups {
  private readonly waiters = new Set<() => void>();

  /** Settles at the next wake(), or when `signal` aborts. */
  next(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const go = () => {
        this.waiters.delete(go);
        signal.removeEventListener("abort", go);
        resolve();
      };
      this.waiters.add(go);
      signal.addEventListener("abort", go, { once: true });
    });
  }

  /** Something happened. */
  wake(): void {
    for (const go of [...this.waiters]) go();
  }
}

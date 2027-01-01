// A run that waits for something before it starts, such as the MCP servers before the first task of --rpc. The task counts
// as running meanwhile: it can be interrupted, and takes messages.
import type { Input, Run } from "@pure-agent/core";

/**
 * The run that `start` gives once `wait` has settled. What is sent to it before then is kept for it, and an interrupt
 * starts it at once, so that it ends as any interrupted run does. One that the run
 * refuses then is left out, and `refused` hears of it: `index` is the number of steers that the run took before it. When `start` throws, reading the run throws that.
 */
export function runAfter(wait: Promise<unknown>, start: () => Run, refused: (index: number, err: unknown) => void): Run {
  const early: Input[] = [];
  let run: Run | undefined;
  let skip = () => {};
  const skipped = new Promise<void>((done) => (skip = done));
  const begin = () => {
    run = start();
    let steers = 0;
    for (const input of early.splice(0))
      try {
        run.send(input);
        if (input.type === "steer") steers++;
      } catch (err) {
        refused(steers, err); // it names a skill that went during the wait: the run has begun, and goes on without it
      }
    return run;
  };
  const started = Promise.race([wait, skipped]).then(begin, begin);
  const result = started.then((r) => r.result);
  result.catch(() => {}); // whoever reads the run gets it
  return {
    send(input) {
      if (run) return run.send(input);
      early.push(input);
      if (input.type === "interrupt") skip();
    },
    result,
    async *[Symbol.asyncIterator]() {
      yield* await started;
    },
  };
}

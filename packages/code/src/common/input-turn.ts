// Letting in what came from outside while the program was busy without a pause.

/**
 * Resolves once the input and the signals that came in during a piece of blocking work have been handed out. The round of
 * the event loop in which the work was done has read its input already, so it takes the end of that round and a whole one.
 */
export async function inputTurn(): Promise<void> {
  for (let round = 0; round < 2; round++) await new Promise<void>((resolve) => setImmediate(resolve));
}

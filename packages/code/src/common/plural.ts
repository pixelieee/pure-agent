// Numbers in words for people and for the model.

/** "1 turn", "2 turns". */
export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

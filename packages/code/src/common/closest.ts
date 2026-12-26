// The name a user probably meant, for "did you mean".

/** The first of `names` that starts with `word`, else the one at most 2 edits away; capitals make no difference. */
export function closestOf(word: string, names: readonly string[]): string | undefined {
  const typed = word.toLowerCase();
  if (!typed) return undefined;
  const prefixed = names.find((n) => n.toLowerCase().startsWith(typed));
  if (prefixed) return prefixed;
  let best: { name: string; d: number } | undefined;
  for (const name of names) {
    const d = distance(typed, name.toLowerCase());
    if (d <= 2 && (!best || d < best.d)) best = { name, d };
  }
  return best?.name;
}

/** Levenshtein distance. */
function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length]!;
}

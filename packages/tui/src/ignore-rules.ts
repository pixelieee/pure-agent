// The rules of a .gitignore, for a directory that is walked without git. A rule is compared with a path in one pass that
// keeps all the places in the rule it may have reached, so the time grows with the length of both, however many stars
// there are. The globs of the search tools (glob-match.ts in @pure-agent/core) are matched the same way, but know lists,
// braces and ignored case, and this package imports none of ours.

/** As much of a .gitignore is read, in characters: the time for each path grows with it. */
const MAX_TEXT = 100_000;

/** A part of a rule. `folders` is `**` with a slash after it: whole folders, or none. A `star` is `*`, or `**` when it is `deep`. */
type Part = { type: "char"; char: string } | { type: "one" } | { type: "star"; deep: boolean } | { type: "folders" };

function partsOf(rule: string): Part[] {
  const parts: Part[] = [];
  for (let i = 0; i < rule.length; i++) {
    const char = rule[i]!;
    if (rule.startsWith("**/", i)) {
      // The folders themselves are a deep star and a slash, which `folders` can leave out.
      parts.push({ type: "folders" }, { type: "star", deep: true }, { type: "char", char: "/" });
      i += 2;
    } else if (rule.startsWith("**", i)) {
      parts.push({ type: "star", deep: true });
      i++;
    } else if (char === "*") parts.push({ type: "star", deep: false });
    else if (char === "?") parts.push({ type: "one" });
    else parts.push({ type: "char", char });
  }
  return parts;
}

/** Whether the parts match the whole path. */
function matches(parts: Part[], path: string): boolean {
  /** `reached[i]`: the path so far may be what stands before part i. */
  let reached = new Uint8Array(parts.length + 1);
  reached[0] = 1;
  /** A star can stand for nothing, and so can folders. */
  const skip = () => {
    for (const [i, part] of parts.entries()) {
      if (!reached[i]) continue;
      if (part.type === "star" || part.type === "folders") reached[i + 1] = 1;
      if (part.type === "folders") reached[i + 3] = 1;
    }
  };
  skip();
  for (const char of path) {
    const next = new Uint8Array(parts.length + 1);
    let any = false;
    for (const [i, part] of parts.entries()) {
      if (!reached[i]) continue;
      const to = part.type === "star" ? i : i + 1;
      const takes =
        part.type === "char" ? part.char === char : part.type === "star" ? part.deep || char !== "/" : part.type === "one" && char !== "/";
      if (takes) {
        next[to] = 1;
        any = true;
      }
    }
    if (!any) return false;
    reached = next;
    skip();
  }
  return reached[parts.length] === 1;
}

/** A matcher for the common .gitignore forms: globs, `**`, a leading or inner `/`, a trailing `/`, `!`. What is over MAX_TEXT is left out. */
export function gitignore(text: string): (path: string, dir: boolean) => boolean {
  const read = text.length > MAX_TEXT ? text.slice(0, text.lastIndexOf("\n", MAX_TEXT) + 1) : text;
  const rules = read
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((line) => {
      let p = line;
      const negate = p.startsWith("!");
      if (negate) p = p.slice(1);
      const dirOnly = p.endsWith("/");
      if (dirOnly) p = p.slice(0, -1);
      const anchored = p.includes("/");
      // A rule for names at any depth. Only `**` in one can also stand for a slash.
      const nameOnly = !anchored && !p.includes("**");
      return { negate, dirOnly, nameOnly, parts: partsOf((anchored || nameOnly ? "" : "**/") + p.replace(/^\//, "")) };
    });
  return (path, dir) => {
    const name = path.slice(path.lastIndexOf("/") + 1);
    let out = false;
    for (const r of rules) if ((dir || !r.dirOnly) && matches(r.parts, r.nameOnly ? name : path)) out = !r.negate;
    return out;
  };
}

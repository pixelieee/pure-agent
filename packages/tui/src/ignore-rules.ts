// The rules of a .gitignore, for a directory that is walked without git. A rule is compared with a path in one pass that
// keeps all the places in the rule it may have reached, so the time grows with the length of both, however many stars
// there are. The globs of the search tools (glob-match.ts in @pure-agent/core) are matched the same way, but know lists,
// braces and ignored case, and this package imports none of ours.

/** A longer rule is left out, in characters: no name needs one, and the time for each path grows with it. */
const MAX_RULE = 1_000;
/** The rules that go beyond this many characters together are left out. Comments do not count. */
const MAX_RULES = 20_000;

/** A part of a rule. `one` is `?`, for one whole character, also an emoji. `folders` is `**` with a slash after it: whole folders, or none. A `star` is `*`, or `**` when it is `deep`. */
type Part = { type: "char"; char: string } | { type: "one" } | { type: "star"; deep: boolean } | { type: "folders" };

function partsOf(rule: string): Part[] {
  const parts: Part[] = [];
  const chars = [...rule]; // whole characters, as the path is read
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i]!;
    const stars = char === "*" && chars[i + 1] === "*";
    if (stars && chars[i + 2] === "/") {
      // The folders themselves are a deep star and a slash, which `folders` can leave out.
      parts.push({ type: "folders" }, { type: "star", deep: true }, { type: "char", char: "/" });
      i += 2;
    } else if (stars) {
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

/** A matcher for the common .gitignore forms: globs, `**`, a leading or inner `/`, a trailing `/`, `!`. Very long rules are left out. */
export function gitignore(text: string): (path: string, dir: boolean) => boolean {
  let length = 0;
  const rules = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && l.length <= MAX_RULE)
    .filter((l) => (length += l.length) <= MAX_RULES)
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

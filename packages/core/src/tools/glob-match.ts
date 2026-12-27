// Matching a path against a glob. A glob becomes a small state machine that is in all its possible states at once, so the
// time grows with the length of the glob times that of the path. A regular expression with many stars tries one way after
// the other, which can take longer than anyone waits.
import { ToolError } from "../types.js";

/** The longest glob that is taken, in characters: a file name takes longer the longer the glob is. */
const MAX_GLOB = 2_000;

/** What a move takes: one character, any but a slash, or any. */
type Takes = { char: string } | "inName" | "any";

/** A place in the glob: the moves that take a character of the path, and the places that are reached without one. */
interface Place {
  moves: { takes: Takes; to: number }[];
  free: number[];
}

/** Where a glob's braces are that have a partner. */
function bracePairs(glob: string[]): Set<number> {
  const open: number[] = [];
  const pairs = new Set<number>();
  for (const [i, ch] of glob.entries()) {
    if (ch === "{") open.push(i);
    else if (ch === "}" && open.length) pairs.add(open.pop()!).add(i);
  }
  return pairs;
}

/** The places of a glob (`**`, `*`, `?`, `{a,b}`): it begins at the first and matches at the last. A brace without its partner is a brace. */
function placesOf(glob: string): Place[] {
  const chars = [...glob];
  const pairs = bracePairs(chars);
  const places: Place[] = [];
  const add = (): number => places.push({ moves: [], free: [] }) - 1;
  /** Where the glob is up to the character that is read: always the place added last. */
  let at = add();
  const take = (takes: Takes) => {
    const to = add();
    places[at]!.moves.push({ takes, to });
    at = to;
  };
  /** The braces around it: where each begins, and where its alternatives end. */
  const braces: { begin: number; ends: number[] }[] = [];
  const alternative = (begin: number) => {
    at = add();
    places[begin]!.free.push(at);
  };
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const brace = braces.at(-1);
    if (ch === "*" && chars[i + 1] === "*" && chars[i + 2] === "/") {
      // Any number of whole folders, or none.
      const begin = at;
      alternative(begin);
      places[at]!.moves.push({ takes: "any", to: at });
      take({ char: "/" });
      places[begin]!.free.push(at);
      i += 2;
    } else if (ch === "*") {
      const deep = chars[i + 1] === "*";
      places[at]!.moves.push({ takes: deep ? "any" : "inName", to: at });
      if (deep) i++;
    } else if (ch === "?") take("inName");
    else if (ch === "{" && pairs.has(i)) {
      braces.push({ begin: at, ends: [] });
      alternative(at);
    } else if (ch === "," && brace) {
      brace.ends.push(at);
      alternative(brace.begin);
    } else if (ch === "}" && brace && pairs.has(i)) {
      braces.pop();
      const ends = [...brace.ends, at];
      at = add();
      for (const end of ends) places[end]!.free.push(at);
    } else take({ char: ch });
  }
  return places;
}

/** The character that stands for its upper and lower case. */
function folded(ch: string): string {
  const upper = ch.toUpperCase();
  return upper.length === ch.length ? upper : ch;
}

/** Whether a path matches one glob, from its beginning to its end. */
function one(glob: string, ignoreCase: boolean): (path: string) => boolean {
  const read = ignoreCase ? folded : (ch: string) => ch;
  const places = placesOf([...glob].map(read).join(""));
  /** Adds a place to those the path may have reached, with what is reached from there for free. */
  const reach = (into: Set<number>, place: number) => {
    const found = [place];
    for (let p = found.pop(); p !== undefined; p = found.pop()) {
      if (into.has(p)) continue;
      into.add(p);
      for (const next of places[p]!.free) found.push(next);
    }
  };
  return (path) => {
    let now = new Set<number>();
    reach(now, 0);
    for (const c of path) {
      const ch = read(c);
      const next = new Set<number>();
      for (const place of now)
        for (const { takes, to } of places[place]!.moves)
          if (takes === "any" || (takes === "inName" ? ch !== "/" : takes.char === ch)) reach(next, to);
      if (!next.size) return false;
      now = next;
    }
    return now.has(places.length - 1);
  };
}

/** The patterns between the commas outside braces; none when there is no such comma. */
function listed(glob: string): string[] {
  const chars = [...glob];
  const pairs = bracePairs(chars);
  const items = [""];
  let depth = 0;
  for (const [i, ch] of chars.entries()) {
    if (pairs.has(i)) depth += ch === "{" ? 1 : -1;
    if (ch === "," && !depth) items.push("");
    else items[items.length - 1] += ch;
  }
  return items.length > 1 ? items.map((item) => item.trim()) : [];
}

/**
 * A function that tells whether a path (relative, with forward slashes) matches the glob, or one of a list of globs. A comma
 * outside braces may be part of a name (`a,b.txt`) or separate the globs of a list (`*.ts,*.js`): both are tried. A glob
 * without "/" matches the file name at any depth. Throws a ToolError for a glob over MAX_GLOB.
 */
export function globMatcher(glob: string, ignoreCase = false): (relative: string) => boolean {
  if (glob.length > MAX_GLOB)
    throw new ToolError(
      `The glob has ${glob.length.toLocaleString("en-US")} characters, and at most ${MAX_GLOB.toLocaleString("en-US")} are taken. Use a wider one, or several calls.`,
    );
  const globs = [glob, ...listed(glob)].map((g) => ({ deep: g.includes("/"), matches: one(g, ignoreCase) }));
  return (relative) => {
    const name = relative.slice(relative.lastIndexOf("/") + 1);
    return globs.some(({ deep, matches }) => matches(deep ? relative : name));
  };
}

/** Whether the path matches the glob (see globMatcher, which is faster for many paths). */
export const matchesGlob = (relative: string, glob: string, ignoreCase = false): boolean => globMatcher(glob, ignoreCase)(relative);

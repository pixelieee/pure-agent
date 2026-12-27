// Changing the user's own hooks in ~/.pure/config.json: adding one, changing, turning off or removing it. A project's
// file is never written. A hook is named by what it is (ownId), so a change made to it meanwhile is noticed.
import { aliasMatcher, checkHook, ownId, parseHooks } from "./hooks.js";
import { isObject, saveUserConfig, userConfigFile } from "./settings.js";

type Json = Record<string, unknown>;
/** A matcher as it counts, to compare two. */
const matcherOf = (matcher: unknown) => (typeof matcher === "string" && matcher ? aliasMatcher(matcher) : undefined);
/** The fields of an entry that a client gives; `event` and `matcher` stand outside of it. */
const FIELDS = ["command", "shell", "timeout", "onFailure", "name", "enabled"];

/** The "hooks" with `by(entry)` in place of each entry that is the hook `id`; groups and events left empty by it go. */
function replaced(hooks: Json, id: string, by: (entry: Json, event: string, matcher: unknown) => Json[]): { hooks: Json; found: boolean } {
  let found = false;
  const inEvent = (event: string, groups: unknown[]) =>
    groups.flatMap((group) => {
      if (!isObject(group) || !Array.isArray(group.hooks)) return [group];
      const entries = group.hooks.flatMap((entry: unknown) => {
        const [def] = parseHooks({ [event]: [{ ...group, hooks: [entry] }] }, "user", "", () => {});
        if (!def || ownId(def) !== id) return [entry];
        found = true;
        return by(entry as Json, event, group.matcher);
      });
      return entries.length || !group.hooks.length ? [{ ...group, hooks: entries }] : [];
    });
  const next = Object.entries(hooks).flatMap(([event, groups]) => {
    if (!Array.isArray(groups)) return [[event, groups]];
    const left = inEvent(event, groups);
    return left.length || !groups.length ? [[event, left]] : [];
  });
  return { hooks: Object.fromEntries(next) as Json, found };
}

/** Save what `change` makes of the "hooks" in the user's file. */
function changeHooks(home: string, change: (hooks: Json) => Json): void {
  saveUserConfig(home, ({ hooks = {} }) => {
    if (!isObject(hooks)) throw new Error(`"hooks" in ${userConfigFile(home)} is not an object; nothing was saved: fix it, then try again`);
    const next = change(hooks);
    return { hooks: Object.keys(next).length ? next : undefined };
  });
}

/** As replaced(). Throws a message for the user when the file does not have the hook, as when somebody changed it meanwhile. */
function replaceIn(home: string, hooks: Json, id: string, by: Parameters<typeof replaced>[2]): Json {
  const { hooks: next, found } = replaced(hooks, id, by);
  if (!found) throw new Error(`not saved: this hook is not, or no longer, in ${userConfigFile(home)}; list the hooks again`);
  return next;
}

/** Write `"enabled": false` to the user's hook with this id, or take it out. Throws when the file has no such hook, or as saveUserConfig does. */
export function enableHook(home: string, id: string, enabled: boolean): void {
  changeHooks(home, (hooks) => replaceIn(home, hooks, id, ({ enabled: _, ...entry }) => [enabled ? entry : { ...entry, enabled: false }]));
}

/** Take the user's hook with this id out of the file. Throws as enableHook does. */
export function removeHook(home: string, id: string): void {
  changeHooks(home, (hooks) => replaceIn(home, hooks, id, () => []));
}

/**
 * Add a hook of the user's: `event`, `matcher` and the fields of an entry. With `id` it takes the place of that one, whole;
 * fields that pure does not know stay, and so does that it is off, unless `enabled` is given. Throws a message for the user
 * when the hook could not be used, when there is the same one already, or as enableHook does; nothing is saved then. Of two
 * equal hooks it changes one: the first that is on.
 */
export function saveHook(home: string, hook: Json, id?: string): void {
  const { event, matcher, ...given } = hook;
  const unknown = Object.keys(given).filter((name) => !FIELDS.includes(name));
  const asGiven: Json = { type: "command", ...given };
  const problem = unknown.length ? `unknown field "${unknown[0]}"` : checkHook(event, matcher, asGiven);
  if (problem) throw new Error(`not saved: ${problem}`);
  if (asGiven.enabled === true) delete asGiven.enabled;
  const groupOf = (e: Json) => ({ ...(matcher ? { matcher } : {}), hooks: [e] });
  const [def] = parseHooks({ [event as string]: [groupOf(asGiven)] }, "user", "", () => {});
  const next = ownId(def!);
  changeHooks(home, (was) => {
    if (next !== id && replaced(was, next, (e) => [e]).found) throw new Error("not saved: there is the same hook already");
    let hooks = was;
    let entry = asGiven; // anew each time: this runs again when the file has changed meanwhile
    let done = false;
    let placed = false;
    let anyOn = false;
    if (id !== undefined) {
      replaced(was, id, (old) => ((anyOn ||= old.enabled !== false), [old]));
      hooks = replaceIn(home, was, id, (old, oldEvent, oldMatcher) => {
        if (done || (anyOn && old.enabled === false)) return [old]; // the same hook once more: only one of them is changed
        done = true;
        const kept = Object.entries(old).filter(([name]) => name !== "type" && !FIELDS.includes(name));
        entry = { ...asGiven, ...Object.fromEntries(kept), ...(old.enabled === false && given.enabled === undefined ? { enabled: false } : {}) };
        if (oldEvent !== event || matcherOf(oldMatcher) !== matcherOf(matcher)) return [];
        placed = true;
        return [entry];
      });
    }
    if (placed) return hooks;
    const groups = hooks[event as string] ?? [];
    if (!Array.isArray(groups))
      throw new Error(`"hooks.${String(event)}" in ${userConfigFile(home)} is not a list; nothing was saved: fix it, then try again`);
    return { ...hooks, [event as string]: [...groups, groupOf(entry)] };
  });
}

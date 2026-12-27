// What the model suggests to remember, until the user accepts or drops it. It waits in a file beside the project's memory,
// for both levels, and never goes to a model from there.
import path from "node:path";
import { changeJson, jsonToChange, textOf } from "../common/change-file.js";
import { readMemory, type MemoryFile } from "./memory.js";
import { memoryText, saidIn, textIn, writableFile } from "./memory-write.js";

/** More than this wait only when nobody looks. */
const MAX = 20;

export interface Suggestion {
  /** Its number, which no later one of the project gets again. */
  id: number;
  level: MemoryFile["level"];
  text: string;
  /** When it was made, in ms since the epoch. */
  time: number;
  /** The saved conversation it comes from; absent when that is not saved. */
  session?: string;
  /** What the conversation had read by then that neither the user nor the project wrote, such as `mcp:docs`. */
  outside: string[];
}

const fileIn = (home: string, cwd: string) => path.join(path.dirname(readMemory(home, cwd)[1]!.path), "suggestions.json");

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** An entry of the file; undefined for what pure did not write so. */
function entry(v: unknown): Suggestion | undefined {
  if (!isObject(v)) return undefined;
  const { id, level, text, time, session, outside } = v;
  if (!Number.isSafeInteger(id) || typeof text !== "string" || typeof time !== "number" || (level !== "global" && level !== "project"))
    return undefined;
  const from = Array.isArray(outside) ? outside.filter((s) => typeof s === "string") : [];
  return { id: id as number, level, text, time, ...(typeof session === "string" ? { session } : {}), outside: from };
}

const listed = (was: Record<string, unknown>): Suggestion[] => (Array.isArray(was.suggestions) ? was.suggestions : []).flatMap((v) => entry(v) ?? []);

/** Those that wait, the oldest first; none when the file can't be read. */
export function readSuggestions(home: string, cwd: string): Suggestion[] {
  try {
    const raw: unknown = JSON.parse(textOf(fileIn(home, cwd)) ?? "{}");
    return isObject(raw) ? listed(raw) : [];
  } catch {
    return [];
  }
}

/** Why the list can't be read, for the user; undefined when it can. */
export function suggestionsProblem(home: string, cwd: string): string | undefined {
  try {
    jsonToChange(fileIn(home, cwd));
    return undefined;
  } catch (err) {
    return (err as Error).message;
  }
}

/** A command of pure's that changes something. A suggestion is shown beside such commands and must not pass for one; the slash can be any sign, before `remember` one that looks like it. */
const COMMAND = /[^\p{L}\p{N}\s,.;:()'-]\s*(?:memory\s+(?:accept|drop|undo)|(?:mcp|hooks)\s+approve)|[/\\\u2044\u2215\u29f8]\s*remember\s/iu;

/** The text as memory keeps it, without a date, which the line gets by itself. Throws, with a message for the model, when what it says can't be kept or shown. */
export function modelText(said: string): string {
  const text = memoryText(textIn(memoryText(said)));
  if (COMMAND.test(text.normalize("NFKC"))) throw new Error("it names a command of pure's, which the user could take for pure's own words");
  return text;
}

/** Put one in the list. Throws, with a message for the model, when memory could not take it, it is there already, or too many wait. */
export function addSuggestion(home: string, cwd: string, s: Omit<Suggestion, "id">): Suggestion {
  const text = modelText(s.text);
  if (saidIn(writableFile(home, cwd, s.level), text)) throw new Error("memory says that already");
  writableFile(home, cwd, "project"); // the list lies in the same folder
  let made: Suggestion | undefined;
  changeJson(fileIn(home, cwd), (was) => {
    const list = listed(was);
    if (list.some((o) => o.text === text)) throw new Error("that is suggested already, and waits for the user");
    if (list.length >= MAX) throw new Error(`${MAX} suggestions wait for the user already, so this one was not added`);
    const id = Math.max(Number.isSafeInteger(was.last) ? (was.last as number) : 0, ...list.map((o) => o.id)) + 1;
    made = { ...s, id, text };
    return { last: id, suggestions: [...list, made] };
  });
  return made!;
}

/** The one with this number. Throws for the user when it no longer waits, or the list can't be read. */
export function suggestion(home: string, cwd: string, id: number): Suggestion {
  const found = listed(jsonToChange(fileIn(home, cwd))).find((s) => s.id === id);
  if (!found) throw new Error(`no suggestion ${id} waits`);
  return found;
}

/** Take one out of the list. Throws as suggestion() does. */
export function dropSuggestion(home: string, cwd: string, id: number): Suggestion {
  const found = suggestion(home, cwd, id);
  changeJson(fileIn(home, cwd), (was) => ({ ...was, suggestions: listed(was).filter((s) => s.id !== id) }));
  return found;
}

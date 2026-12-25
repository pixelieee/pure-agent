// Replay (AgentOptions.replay): what a recorded log holds, sorted by when a run needs it. The agent asks here instead
// of calling the model, listing files and tools, or running hooks, and records what it is given.
import type { CatalogRecord } from "./deferred.js";
import type { HookRecord } from "./hooks.js";
import type { InstructionsRecord } from "./instructions.js";
import type { LogEvent, ModelMessage } from "./types.js";

type ToolResult = Extract<LogEvent, { type: "tool_result" }>;
/** A prompt or model turn by its ordinal in the recorded log: approvals and notices can differ on replay, so indexes do. */
type Anchor = { type: "user" | "model_response"; ordinal: number };
type Group = { event: LogEvent; anchor: Anchor | undefined }[];
type Turn = {
  message: ModelMessage;
  results: Map<string, ToolResult[]>;
  hooks: Map<string, HookRecord[]>;
};

function isToolHook(event: HookRecord["event"]): boolean {
  return event === "PreToolUse" || event === "PostToolUse" || event === "PostToolUseFailure";
}

/** Where a log stands: "<prompts>:<model turns>". */
const position = (log: readonly LogEvent[]): string =>
  `${log.filter((e) => e.type === "user").length}:${log.filter((e) => e.type === "model_response").length}`;

/** A recorded log, handed out piece by piece as a run comes to each point. `log` arguments are the running agent's own log. */
export class Replay {
  /** Instruction events, by the number of prompts before them. */
  private readonly instructionEvents = new Map<number, InstructionsRecord>();
  /** Catalog events, by position. */
  private readonly catalogEvents = new Map<string, CatalogRecord>();
  /** Hook effects outside model turns, by "<event>|<id>". */
  private readonly hookEvents = new Map<string, HookRecord[]>();
  /** Compactions, with the hook and instruction events around them, by position. */
  private readonly compactions = new Map<string, Group>();
  private readonly turns: Turn[] = [];
  /** The model turn being replayed. */
  private turn?: Turn;

  constructor(source: { log: readonly LogEvent[]; tools?: "replay" | "execute" }) {
    let prompts = 0;
    let turns = 0;
    const anchors = new Map<number, Anchor>();
    let group: Group | undefined;
    let current: Turn | undefined;
    for (const [index, e] of source.log.entries()) {
      // A compaction is replayed as a whole: its hooks, the record, the epoch's instructions and SessionStart.
      if (
        e.type === "compaction" ||
        (e.type === "hook" && !isToolHook(e.event) && e.id.startsWith("compact:")) ||
        (e.type === "instructions" && e.reason === "compact")
      ) {
        if (!group) this.compactions.set(`${prompts}:${turns}`, (group = []));
        const anchor = e.type === "compaction" && e.ok ? anchors.get(e.firstKept) : undefined;
        group.push({ event: structuredClone(e), anchor });
        continue;
      }
      group = undefined;
      if (e.type === "user") {
        anchors.set(index, { type: e.type, ordinal: prompts++ });
        current = undefined;
      }
      if (e.type === "model_response") {
        anchors.set(index, { type: e.type, ordinal: turns++ });
        current = { message: structuredClone(e.message), results: new Map(), hooks: new Map() };
        this.turns.push(current);
      }
      if (e.type === "tool_result" && current && source.tools !== "execute") {
        const results = current.results;
        results.set(e.id, [...(results.get(e.id) ?? []), structuredClone(e)]);
      }
      if (e.type === "instructions") this.instructionEvents.set(prompts, e);
      if (e.type === "catalog") this.catalogEvents.set(`${prompts}:${turns}`, e);
      if (e.type !== "hook") continue;
      const key = `${e.event}|${e.id}`;
      const hooks = current && isToolHook(e.event) ? current.hooks : this.hookEvents;
      hooks.set(key, [...(hooks.get(key) ?? []), structuredClone(e)]);
    }
  }

  /** Go on to the next recorded model turn: its message, or undefined when the log has no more. */
  nextTurn(): ModelMessage | undefined {
    this.turn = this.turns.shift();
    return this.turn && structuredClone(this.turn.message);
  }

  /** Leave the model turn being replayed: its results and hooks no longer apply. */
  leaveTurn(): void {
    this.turn = undefined;
  }

  /** The instructions event recorded at this prompt. */
  instructions(log: readonly LogEvent[]): InstructionsRecord | undefined {
    return structuredClone(this.instructionEvents.get(log.filter((e) => e.type === "user").length));
  }

  /** The catalog event recorded at this point, once. */
  catalog(log: readonly LogEvent[]): CatalogRecord | undefined {
    const key = position(log);
    const rec = this.catalogEvents.get(key);
    this.catalogEvents.delete(key);
    return structuredClone(rec);
  }

  /** What the hooks for an event did: a tool hook's in this model turn, any other's in the whole log. */
  hooks(event: HookRecord["event"], id: string): readonly HookRecord[] {
    return (isToolHook(event) ? this.turn?.hooks : this.hookEvents)?.get(`${event}|${id}`) ?? [];
  }

  /**
   * The compaction recorded at this point, once, with the events around it, in order. Its `firstKept` is the index in
   * `log` of the same prompt or model turn. Throws when that is not there.
   */
  compaction(log: readonly LogEvent[]): LogEvent[] | undefined {
    const key = position(log);
    const group = this.compactions.get(key);
    if (!group) return undefined;
    const events = structuredClone(group).map(({ event, anchor }) => {
      if (event.type === "compaction" && event.ok) event.firstKept = cutAt(log, anchor, event.firstKept);
      return event;
    });
    this.compactions.delete(key);
    return events;
  }

  /** Whether this model turn has a recorded result left for a call. */
  hasResult(id: string): boolean {
    return (this.turn?.results.get(id)?.length ?? 0) > 0;
  }

  /** Take the recorded result of a call: the first with its name, or else the first with its ID. */
  takeResult(id: string, name: string): ToolResult | undefined {
    const results = this.turn?.results.get(id);
    const index = results?.findIndex((e) => e.name === name) ?? -1;
    return results?.splice(Math.max(index, 0), 1)[0];
  }

  /**
   * Drop the recorded result of a call that did not run. Rejections are logged before approved calls run, even when
   * they share an ID and appear later in the response.
   */
  dropRejection(id: string, name: string, output: string): void {
    const results = this.turn?.results.get(id);
    if (!results?.length) return;
    const matches = (e: ToolResult) => e.isError === true && e.name === name;
    let index = results.findIndex((e) => matches(e) && e.output === output);
    if (index < 0) index = results.findIndex(matches);
    if (index >= 0) results.splice(index, 1);
  }
}

/** The index in `log` of the prompt or model turn that a compaction kept first. */
function cutAt(log: readonly LogEvent[], anchor: Anchor | undefined, firstKept: number): number {
  if (!anchor) throw new Error(`The replayed compaction has an invalid firstKept index: ${firstKept}.`);
  const { type, ordinal } = anchor;
  let seen = 0;
  const cut = log.findIndex((entry) => entry.type === type && seen++ === ordinal);
  if (cut < 0) throw new Error(`Replay is missing ${type} #${ordinal + 1} for compaction firstKept ${firstKept}.`);
  return cut;
}

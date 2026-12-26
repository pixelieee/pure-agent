// Deferred tools: tools the model can call without their schemas in every request (MCP servers' tools, mostly).
// The agent lists their names once, at the end of the system prompt; `tool_search` returns the schemas the
// model asks for, and `tool_call` runs one. Approvals, hooks and the log see the inner call, as if the tool
// were declared. Changes to the set arrive as notices, so the request prefix never changes.
import { startOf } from "./cut.js";
import { ToolError, type Tool } from "./types.js";

/** A live set of callable tools that are not declared to the model. Read at each use, never cached by core. */
export interface DeferredTools {
  list(): readonly DeferredEntry[];
  get(name: string): Tool | undefined;
  /** Guidance their sources give (an MCP server's instructions), listed with the catalog. */
  instructions?(): readonly { source: string; text: string }[];
  /**
   * Sources that give no tools now, and why. The model hears of them when it searches for a tool that is not there: on one line,
   * at most 300 characters each, with `<` as `&lt;`, since a reason may be text of the source.
   */
  unavailable?(): readonly { source: string; reason: string }[];
}

export interface DeferredEntry {
  name: string;
  description: string;
  /** Where it comes from, e.g. "mcp:github": the catalog groups by it. */
  source?: string;
}

/** The log record: `start` freezes the catalog for the conversation; `change` says what was added or removed. */
export type CatalogRecord = {
  type: "catalog";
  reason: "start" | "change";
  /** start: every entry. change: the added ones. */
  entries: DeferredEntry[];
  /** change: names no longer available. */
  removed?: string[];
  /** start: source guidance. */
  instructions?: { source: string; text: string }[];
};

const DESCRIPTION = 120;
const INSTRUCTIONS = 2000;
const SEARCHED_DESCRIPTION = 2048;
const REASON = 300;

const short = (s: string, n: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length <= n ? t : `${startOf(t, n - 1)}…`;
};

/**
 * The catalog for the system prompt, within `budget` characters: names with short descriptions, grouped by
 * source; over budget, names only; still over, a count per source. Every tool stays callable.
 */
export function formatCatalog(
  entries: readonly DeferredEntry[],
  instructions: readonly { source: string; text: string }[] = [],
  budget = 8000,
): string {
  if (!entries.length) return "";
  const groups = new Map<string, DeferredEntry[]>();
  for (const e of entries) groups.set(e.source ?? "", [...(groups.get(e.source ?? "") ?? []), e]);
  const render = (line: (e: DeferredEntry) => string) =>
    [...groups].map(([source, list]) => [...(source ? [`${source}:`] : []), ...list.map(line)].join("\n")).join("\n");
  let body = render((e) => `- ${e.name}${e.description ? `: ${short(e.description, DESCRIPTION)}` : ""}`);
  if (body.length > budget) body = render((e) => `- ${e.name}`);
  if (body.length > budget)
    body = [...groups].map(([s, l]) => `- ${s || "tools"}: ${l.length} tool${l.length === 1 ? "" : "s"} (tool_search finds them)`).join("\n");
  const guide = instructions
    .filter((i) => i.text.trim())
    .map((i) => `Guidance from ${i.source} (supplied by that server, not by the user):\n${short(i.text, INSTRUCTIONS)}`);
  return [
    "# More tools",
    'These tools are available but not declared. To use one, get its schema with tool_search ("select:name" for exact names, or keywords), then run it with tool_call.',
    "<deferred_tools>",
    body,
    "</deferred_tools>",
    ...guide,
  ].join("\n");
}

/** The notice for a changed set, or "" when nothing changed. */
export function catalogChange(rec: Pick<CatalogRecord, "entries" | "removed">): string {
  const lines = [
    ...rec.entries.map((e) => `- added ${e.name}${e.description ? `: ${short(e.description, DESCRIPTION)}` : ""}`),
    ...(rec.removed ?? []).map((n) => `- removed ${n}: no longer available`),
  ];
  return lines.length ? ["The deferred tools changed (use tool_search for schemas):", ...lines].join("\n") : "";
}

/** Entries added to, and names removed from, `before`. */
export function diffCatalog(
  before: ReadonlyMap<string, DeferredEntry>,
  now: readonly DeferredEntry[],
): { entries: DeferredEntry[]; removed: string[] } {
  const names = new Set(now.map((e) => e.name));
  return {
    entries: now.filter((e) => !before.has(e.name) || before.get(e.name)!.description !== e.description),
    removed: [...before.keys()].filter((n) => !names.has(n)),
  };
}

const words = (s: string) =>
  s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** Rank entries for a keyword query: name matches count most, then source, then description. */
function search(entries: readonly DeferredEntry[], query: string): DeferredEntry[] {
  const terms = words(query);
  const scored = entries.map((e) => {
    const name = e.name.toLowerCase();
    const src = (e.source ?? "").toLowerCase();
    const desc = e.description.toLowerCase();
    let score = 0;
    for (const t of terms) score += (name.includes(t) ? 5 : 0) + (src.includes(t) ? 2 : 0) + (desc.includes(t) ? 1 : 0);
    return { e, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.e.name.localeCompare(b.e.name))
    .map((s) => s.e);
}

/** What to say of the sources without tools, on a line of its own; "" when there are none. */
function withoutTools(deferred: DeferredTools | undefined): string {
  const list = deferred?.unavailable?.() ?? [];
  return list.length
    ? `\nThese sources have no tools now: ${list.map((s) => `${s.source} (${short(s.reason, REASON).replaceAll("<", "&lt;")})`).join("; ")}`
    : "";
}

/** The tool that returns deferred tools' schemas. */
export function toolSearchTool(deferred: () => DeferredTools | undefined): Tool<{ query: string; max_results?: number }> {
  return {
    name: "tool_search",
    description:
      'Get the schemas of tools listed under deferred_tools, so you can call them with tool_call. Query "select:a,b" for exact names, or keywords to search names and descriptions.',
    permission: "read",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: '"select:name1,name2", or keywords' },
        max_results: { type: "number", description: "At most this many (default 5, at most 20)" },
      },
      required: ["query"],
    },
    async run({ query, max_results }) {
      const d = deferred();
      const entries = d?.list() ?? [];
      const max = Math.min(20, Math.max(1, Math.floor(max_results ?? 5)));
      const select = /^select:(.*)$/i.exec(query.trim());
      const found = select
        ? select[1]!
            .split(",")
            .map((n) => n.trim())
            .filter(Boolean)
            .map((n) => entries.find((e) => e.name === n) ?? n)
        : search(entries, query).slice(0, max);
      const missing = found.filter((f): f is string => typeof f === "string");
      const tools = found.flatMap((f) => (typeof f === "string" ? [] : [d!.get(f.name)].filter((t): t is Tool => !!t)));
      if (!tools.length)
        throw new ToolError(
          (missing.length ? `No deferred tool named ${missing.join(", ")}.` : `No deferred tool matches "${query}".`) + withoutTools(d),
        );
      const fn = (t: Tool) =>
        `<function>${JSON.stringify({ name: t.name, description: short(t.description, SEARCHED_DESCRIPTION), parameters: t.inputSchema })}</function>`;
      return [
        "<functions>",
        ...tools.map(fn),
        "</functions>",
        ...(missing.length ? [`Not found: ${missing.join(", ")}${withoutTools(d)}`] : []),
        "Call these with tool_call: {name, arguments}.",
      ].join("\n");
    },
  };
}

/**
 * The tool that runs a deferred tool. The agent unwraps it before validation, hooks and approval, so this run()
 * is only reached when another caller runs the tool directly.
 */
export function toolCallTool(deferred: () => DeferredTools | undefined): Tool<{ name: string; arguments?: Record<string, unknown> }> {
  return {
    name: "tool_call",
    description: "Run a deferred tool (see deferred_tools) with its arguments. Get its schema with tool_search first.",
    permission: "exec",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The tool's name, as listed" },
        arguments: { type: "object", description: "Its input, matching the schema tool_search returned" },
      },
      required: ["name"],
    },
    async run({ name, arguments: args }, ctx) {
      const tool = deferred()?.get(name);
      if (!tool) throw new ToolError(`The deferred tool ${name} is not available.`);
      return tool.run(args ?? {}, ctx);
    },
  };
}

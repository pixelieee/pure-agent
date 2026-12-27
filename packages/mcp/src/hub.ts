// McpHub: every MCP server of a process, served to agents as deferred tools (and, for some, declared tools).
import { type DeferredEntry, type DeferredTools, type Permission, type Tool, type ToolContext, ToolError } from "@pure-agent/core";
import { checkServer, type McpScope, type McpServerConfig, mcpToolName, serverHash } from "./config.js";
import { Connection, type McpState } from "./connection.js";
import { type Spill, toOutput } from "./result.js";

/** The hints a server gives about a tool. Shown, never trusted: only `autoApprove` turns one into an approval. */
export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** A server's tool as an agent tool, with where it comes from. */
export interface McpTool extends Tool<Record<string, unknown>> {
  server: string;
  /** The tool's own name on its server. */
  tool: string;
  /** "mcp:<server>", as in the catalog. */
  source: string;
  annotations?: McpToolAnnotations;
}

export interface McpServerStatus {
  name: string;
  scope: McpScope;
  state: McpState;
  transport: "stdio" | "http";
  /** Tools listed (the last good list while disconnected). */
  tools: number;
  error?: string;
  protocol?: string;
  /** Environment variables the declaration set that a project server may not. */
  droppedEnv?: string[];
}

export interface McpHubOptions {
  /** Each server's scope (default "user"). */
  scopes?: Record<string, McpScope>;
  /**
   * Values in a server's declaration that came from elsewhere, such as environment variables, by server and by the name that is
   * put in place of each in error texts.
   */
  secrets?: Record<string, Record<string, string>>;
  /** Working directory for stdio servers without their own. Default: this process's. */
  cwd?: string;
  /** Saves an output over 20,000 characters and returns its path; without it, long output is only cut. */
  spill?: (text: string, tool: { server: string; tool: string }) => Promise<string>;
  /** How this client introduces itself. */
  client?: { name: string; version: string };
}

/** What goes with the declarations of the servers. */
type AboutServers = Pick<McpHubOptions, "scopes" | "secrets">;

const INSTRUCTIONS = 2000;

/** Whether two declarations of a server run the same, apart from `enabled`. */
const sameServer = (name: string, a: McpServerConfig, b: McpServerConfig) =>
  serverHash(name, { ...a, enabled: undefined }) === serverHash(name, { ...b, enabled: undefined });
/** Whether a server's tools are listed: from its first connection on, also while it is gone or connects again. */
const listed = (s: Connection): boolean => s.state === "ready" || s.state === "disconnected" || (s.state === "connecting" && s.tools.length > 0);

/**
 * The MCP servers of one process. Starts them in parallel; a server that fails never fails the others. Its
 * `list()`/`get()` serve the tools of every server that has connected (the last good list through a disconnect)
 * as deferred tools for `AgentOptions.deferred`. Share one hub between an agent, its forks and its sub-agents.
 */
export class McpHub implements DeferredTools {
  private servers = new Map<string, Connection>();
  private readonly listeners = new Set<() => void>();
  /** The tools given out by directTools(), with the server each was taken from. */
  private readonly declared = new Map<string, Connection>();
  private toolMap = new Map<string, McpTool>();
  /** The server that each tool given out reaches, and the tool's name there. */
  private readonly reaches = new WeakMap<object, { server: Connection; tool: string }>();
  private dirty = true;
  private started?: Promise<void>;
  /** Servers that replace() has closed and that may still run, by name: one that takes the name starts after them. */
  private readonly ending = new Map<string, Promise<void>>();
  /** One shared startup per replacement while the server it replaces is still ending. */
  private readonly opening = new WeakMap<Connection, Promise<void>>();
  /** What the replace() calls so far have started and closed. */
  private replaced: Promise<void> = Promise.resolve();

  constructor(
    servers: Record<string, McpServerConfig>,
    private readonly opts: McpHubOptions = {},
  ) {
    for (const [name, config] of Object.entries(servers)) this.servers.set(name, this.connection(name, config, opts));
  }

  private connection(name: string, config: McpServerConfig, about: AboutServers): Connection {
    const { cwd, client = { name: "pure-agent", version: "0.1.0" } } = this.opts;
    const conn = new Connection(name, config, {
      scope: about.scopes?.[name] ?? "user",
      secrets: about.secrets?.[name],
      cwd,
      client,
      changed: () => this.changed(),
    });
    const problems = checkServer(name, config);
    if (problems.length) {
      conn.state = "failed";
      conn.error = problems.join("; ");
    }
    return conn;
  }

  /**
   * Go by these declarations instead. A server that is not among them, is turned off or is declared otherwise than before
   * is closed; one that is new, turned on or declared otherwise connects, after the one it replaces has ended. The others
   * stay as they are. The tools are right at once. `closed` has the names of the closed servers; `done` resolves when
   * every server has closed, connected or failed, and never rejects.
   */
  replace(servers: Record<string, McpServerConfig>, about: AboutServers = {}): { closed: string[]; done: Promise<void> } {
    const before = this.servers;
    const fresh: Connection[] = [];
    this.servers = new Map();
    for (const [name, config] of Object.entries(servers)) {
      const old = before.get(name);
      const same =
        old?.scope === (about.scopes?.[name] ?? "user") &&
        (old.state === "disabled") === (config.enabled === false) &&
        sameServer(name, old.config, config);
      const conn = same ? old : this.connection(name, config, about);
      this.servers.set(name, conn);
      if (!same) fresh.push(conn);
    }
    const gone = [...before.values()].filter((s) => this.servers.get(s.name) !== s);
    const pendingClose = gone.map((s) => {
      const prev = this.ending.get(s.name);
      let closed!: () => void;
      const doneClosing = new Promise<void>((resolve) => {
        closed = resolve;
      });
      this.ending.set(s.name, doneClosing);
      return { s, prev, doneClosing, closed };
    });
    for (const { s, prev, doneClosing, closed } of pendingClose) {
      void Promise.allSettled([prev, s.close()]).then(() => {
        if (this.ending.get(s.name) === doneClosing) this.ending.delete(s.name);
        closed();
      });
    }
    const closing = pendingClose.map(({ doneClosing }) => doneClosing);
    this.changed();
    const starting = fresh.filter((s) => s.state === "connecting").map((s) => this.open(s, false));
    // Those that stay and that start() has not been asked for: they are started now, and the new ones as said above.
    const rest = [...this.servers.values()].filter((s) => s.state === "connecting" && !fresh.includes(s));
    this.started ??= Promise.allSettled(rest.map((s) => this.open(s, false))).then(() => {});
    const done = Promise.allSettled([...closing, ...starting]).then(() => {});
    this.replaced = Promise.all([this.replaced, done]).then(() => {});
    return { closed: gone.map((s) => s.name), done };
  }

  /** Connect every enabled server, in parallel. Resolves when all have connected or failed; never rejects. */
  start(): Promise<void> {
    this.started ??= Promise.allSettled([...this.servers.values()].filter((s) => s.state === "connecting").map((s) => this.open(s, false))).then(
      () => {},
    );
    return this.started;
  }

  /** Wait up to `ms` for start(), and for what replace() has started, also meanwhile. */
  async ready(ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const all = async () => {
      for (let last: Promise<void> | undefined; last !== this.replaced; ) {
        last = this.replaced;
        await Promise.all([this.start(), last]);
      }
    };
    await Promise.race([all(), new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
    clearTimeout(timer);
  }

  /** The deferred tools: every listed tool not declared through directTools(). */
  list(): readonly DeferredEntry[] {
    return [...this.tools().values()]
      .filter((t) => this.declared.get(t.name) !== this.servers.get(t.server))
      .map((t) => ({ name: t.name, description: t.description, source: t.source }));
  }

  get(name: string): McpTool | undefined {
    return this.tools().get(name);
  }

  /** Guidance from connected servers that gave some, at most 2,000 characters each. */
  instructions(): readonly { source: string; text: string }[] {
    return [...this.servers.values()].flatMap((s) =>
      s.instructions && listed(s) ? [{ source: `mcp:${s.name}`, text: s.instructions.slice(0, INSTRUCTIONS) }] : [],
    );
  }

  /** Servers whose tools are not listed: connecting for the first time, or failed. One that dropped keeps its last list. */
  unavailable(): readonly { source: string; reason: string }[] {
    return [...this.servers.values()].flatMap((s) =>
      s.state === "connecting" && !listed(s)
        ? [{ source: `mcp:${s.name}`, reason: "still connecting; its tools will be announced" }]
        : s.state === "failed"
          ? [
              {
                source: `mcp:${s.name}`,
                reason: `did not start; tell the user instead of looking for it. The error, as text from the server: ${s.error}`,
              },
            ]
          : [],
    );
  }

  /**
   * The tools of servers with `exposure: "direct"` that are listed now, to declare to the model (AgentOptions.tools).
   * Call it once, before the first request: a direct server that connects later is served as deferred instead.
   * A declared tool whose server drops it, or was replaced, answers that it is unavailable.
   */
  directTools(): McpTool[] {
    const out = [...this.tools().values()].filter((t) => this.servers.get(t.server)?.config.exposure === "direct");
    return out.map((t) => {
      const from = this.servers.get(t.server)!;
      this.declared.set(t.name, from);
      // A server in its place may be another program, with another `autoApprove`: its tools are served as deferred.
      const now = () => (this.servers.get(t.server) === from && this.get(t.name)) || unavailable(t);
      const tool: McpTool = { ...t, run: (input, ctx) => now().run(input, ctx) };
      this.reaches.set(tool, { server: from, tool: t.tool });
      return tool;
    });
  }

  /**
   * Whether a tool that this hub gave out still is one of the server declared now under its server's name. After replace() the
   * same tool name may stand for another program, so what is decided about the name is not for this tool. True for any other tool.
   */
  serves(tool: object): boolean {
    const from = this.reaches.get(tool)?.server;
    return !from || this.servers.get(from.name) === from;
  }

  /**
   * Whether the user's declaration of its server lets a tool that this hub gave out ask in plan mode (`askInPlan`). False for any
   * other tool, and for each of a project's server, whatever its declaration says.
   */
  asksInPlan(tool: object): boolean {
    const from = this.reaches.get(tool);
    return from?.server.scope === "user" && from.server.config.askInPlan?.includes(from.tool) === true;
  }

  status(): McpServerStatus[] {
    return [...this.servers.values()].map((s) => ({
      name: s.name,
      scope: s.scope,
      state: s.state,
      transport: s.transport,
      tools: s.tools.length,
      ...(s.error ? { error: s.error } : {}),
      ...(s.protocol ? { protocol: s.protocol } : {}),
      ...(s.dropped.length ? { droppedEnv: [...s.dropped] } : {}),
    }));
  }

  /** The names a server gives its tools, in its order: those counted in status(). Empty for a server there is not. */
  toolNames(server: string): string[] {
    return this.servers.get(server)?.tools.map((t) => t.name) ?? [];
  }

  /** Called on every change of a server's state or tools. Returns an unsubscribe function. */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Reconnect one server now (from /mcp), also right after it failed. Rejects with the reason it is unavailable. */
  async reconnect(name: string): Promise<void> {
    const s = this.servers.get(name);
    if (!s) throw new Error(`No MCP server named ${name}.`);
    await this.open(s, true);
  }

  /** Start a server declared with `enabled: false` (one the user has just approved). Rejects like reconnect(). */
  async enable(name: string): Promise<void> {
    const s = this.servers.get(name);
    if (!s) throw new Error(`No MCP server named ${name}.`);
    if (s.state === "disabled") s.state = "connecting";
    const task = this.open(s, true);
    this.replaced = Promise.allSettled([this.replaced, task]).then(() => {});
    await task;
  }

  /** Start `s` once any server it replaces has ended, sharing that startup with callers that arrive meanwhile. */
  private open(s: Connection, force: boolean): Promise<void> {
    if (s.state === "disabled" || s.state === "closed") return s.connect(force);
    const active = this.opening.get(s);
    if (active) return active;
    const end = this.ending.get(s.name);
    if (!end) return s.connect(force);
    let task!: Promise<void>;
    task = (async () => {
      try {
        await end;
        await s.connect(force);
      } finally {
        if (this.opening.get(s) === task) this.opening.delete(s);
      }
    })();
    this.opening.set(s, task);
    return task;
  }

  /** Stop every server (stdio processes end), within 5 s each. */
  async close(): Promise<void> {
    await Promise.allSettled([...[...this.servers.values()].map((s) => s.close()), ...this.ending.values()]);
  }

  private changed(): void {
    this.dirty = true;
    for (const fn of this.listeners) fn();
  }

  /** Every listed tool by its model-facing name, rebuilt when a server's list or state changed. */
  private tools(): Map<string, McpTool> {
    if (!this.dirty) return this.toolMap;
    const map = new Map<string, McpTool>();
    for (const s of this.servers.values()) {
      if (!listed(s)) continue;
      for (const t of s.tools) {
        const name = mcpToolName(s.name, t.name, new Set(map.keys()));
        map.set(name, this.wrap(s, name, t));
      }
    }
    this.toolMap = map;
    this.dirty = false;
    return map;
  }

  private wrap(s: Connection, name: string, t: Connection["tools"][number]): McpTool {
    const annotations = t.annotations as McpToolAnnotations | undefined;
    const auto = s.config.autoApprove ?? "none";
    const permission: Permission = auto === "all" || (auto === "readOnly" && annotations?.readOnlyHint === true) ? "read" : "exec";
    const spill: Spill | undefined = this.opts.spill && ((text) => this.opts.spill!(text, { server: s.name, tool: t.name }));
    const tool: McpTool = {
      name,
      server: s.name,
      tool: t.name,
      source: `mcp:${s.name}`,
      description: t.description ?? t.title ?? annotations?.title ?? "",
      inputSchema: (t.inputSchema ?? { type: "object" }) as Tool["inputSchema"],
      permission,
      // Trusted to run without asking; only one that is said to read is known to.
      ...(permission === "read" && annotations?.readOnlyHint !== true ? { mayChange: true } : {}),
      ...(annotations ? { annotations } : {}),
      run: async (input: Record<string, unknown>, ctx: ToolContext) => toOutput(await s.call(t.name, input ?? {}, ctx.signal), spill),
    };
    this.reaches.set(tool, { server: s, tool: t.name });
    return tool;
  }
}

function unavailable(t: McpTool): McpTool {
  return {
    ...t,
    run: async () => {
      throw new ToolError(`The MCP tool ${t.name} is no longer available from ${t.server}.`);
    },
  };
}

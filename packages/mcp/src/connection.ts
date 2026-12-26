// One MCP server: connecting (with the era fallback), its last good tool list, reconnects and calls.
import { Client, SdkError, SdkErrorCode, StreamableHTTPClientTransport, type Tool as McpTool } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { ToolError } from "@pure-agent/core";
import { type McpScope, type McpServerConfig, seconds } from "./config.js";
import { serverEnv } from "./env.js";
import { launch } from "./launch.js";
import { maskOf } from "./mask.js";
import type { CallResult } from "./result.js";

/** Where a server is: "disconnected" keeps its last tool list, and the next call reconnects. */
export type McpState = "connecting" | "ready" | "failed" | "disconnected" | "disabled" | "closed";

type Mode = "legacy" | "auto" | { pin: string };

const STDERR_TAIL = 2000;
/** Crash guard: this many failed connects within the window refuse new attempts for the window. */
const GUARD_FAILURES = 5;
const GUARD_MS = 30_000;
/** Backoff between attempts after a failure: 1 s, doubling, at most 30 s. */
const BACKOFF_MS = [1000, 30_000] as const;
const CALL_CAP_MS = 3_600_000;
const CLOSE_MS = 5000;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Race `p` against `ms`; on timeout, `onTimeout` runs and the promise rejects. */
function within<T>(p: Promise<T>, ms: number, what: string, onTimeout: () => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        onTimeout();
        reject(new Error(`${what} timed out after ${ms / 1000} s`));
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export interface ConnectionOptions {
  scope: McpScope;
  /** Values of the declaration to keep out of errors, by the names to put in their place. */
  secrets?: Record<string, string>;
  cwd?: string;
  client: { name: string; version: string };
  /** Called when the state or the tool list changes. */
  changed(): void;
}

/** One server's connection. The hub owns it; it never throws past connect() and call(). */
export class Connection {
  state: McpState;
  error?: string;
  tools: McpTool[] = [];
  instructions?: string;
  /** The negotiated protocol version, once connected. */
  protocol?: string;
  /** Environment variables the declaration set but a project server may not (see serverEnv). */
  dropped: string[] = [];
  private session?: { client: Client; transport: StdioClientTransport | StreamableHTTPClientTransport };
  private pending?: Promise<void>;
  private closing?: Promise<void>;
  private stderr = "";
  private stderrCut = false;
  private masker?: (text: string, cut?: boolean) => string;
  private failures: number[] = [];
  private nextAttempt = 0;
  private streak = 0;

  constructor(
    readonly name: string,
    readonly config: McpServerConfig,
    private readonly opts: ConnectionOptions,
  ) {
    this.state = config.enabled === false ? "disabled" : "connecting";
  }

  /** Takes the declaration's own values, which may be keys, out of a text. Made at the first error: most servers have none. */
  private mask(text: string, cut?: boolean): string {
    this.masker ??= maskOf(this.config, this.config.cwd ?? this.opts.cwd, this.opts.secrets);
    return this.masker(text, cut);
  }

  get transport(): "stdio" | "http" {
    return this.config.url ? "http" : "stdio";
  }

  private get client(): Client | undefined {
    return this.session?.client;
  }

  /**
   * Connect, or join the attempt in progress. Rejects with a message fit for the model. After a failure it refuses for a
   * while, except with `now`: the user asks for it, and may have mended the cause.
   */
  connect(now = false): Promise<void> {
    if (this.state === "disabled" || this.state === "closed") return Promise.reject(new ToolError(`The MCP server ${this.name} is ${this.state}.`));
    this.pending ??= this.open(now).finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private ensureOpen(): void {
    if (this.state === "closed") throw new ToolError(`The MCP server ${this.name} is closed.`);
  }

  /** Throws while a server that failed is given time. */
  private checkWait(): void {
    const now = Date.now();
    this.failures = this.failures.filter((t) => now - t < GUARD_MS);
    if (this.failures.length >= GUARD_FAILURES)
      throw new ToolError(
        `The MCP server ${this.name} failed ${GUARD_FAILURES} times in ${GUARD_MS / 1000} s; not retrying yet. Last error: ${this.error}`,
      );
    if (now < this.nextAttempt)
      throw new ToolError(`The MCP server ${this.name} is unavailable (${this.error}); retrying in ${Math.ceil((this.nextAttempt - now) / 1000)} s.`);
  }

  private async open(now: boolean): Promise<void> {
    if (!now) this.checkWait();
    this.set("connecting");
    const c = this.config;
    const first: Mode =
      c.protocol === "legacy" ? "legacy" : c.protocol === "2026-07-28" ? { pin: "2026-07-28" } : this.transport === "stdio" ? "legacy" : "auto";
    const second: Mode | undefined = c.protocol && c.protocol !== "auto" ? undefined : this.transport === "stdio" ? "auto" : "legacy";
    try {
      try {
        await this.handshake(first);
      } catch (err) {
        this.ensureOpen();
        if (!second) throw err;
        await this.handshake(second);
      }
      this.ensureOpen();
      const list = await within(this.client!.listTools(), seconds(c.timeouts?.listSec, 30), "tools/list", () => {});
      this.ensureOpen();
      this.tools = list.tools;
      this.instructions = this.client!.getInstructions() || undefined;
      this.protocol = this.client!.getNegotiatedProtocolVersion();
      this.error = undefined;
      this.failures = [];
      this.nextAttempt = 0;
      this.streak = 0;
      this.set("ready");
    } catch (err) {
      await this.drop();
      this.ensureOpen();
      this.failures.push(Date.now());
      this.nextAttempt = Date.now() + Math.min(BACKOFF_MS[1], BACKOFF_MS[0] * 2 ** this.streak++);
      const tail = this.mask(this.stderr, this.stderrCut).trim().split("\n").slice(-3).join(" | ");
      this.error = `${this.mask(message(err))}${tail ? ` (stderr: ${tail})` : ""}`;
      // Keep the last good tool list: the server may come back.
      this.set(this.tools.length ? "disconnected" : "failed");
      throw new ToolError(`The MCP server ${this.name} is unavailable: ${this.error}`);
    }
  }

  private async handshake(mode: Mode): Promise<void> {
    await this.drop();
    this.ensureOpen();
    const c = this.config;
    const client = new Client(this.opts.client, {
      versionNegotiation: { mode },
      logger: {},
      listChanged: {
        tools: {
          debounceMs: 300,
          onChanged: (err, tools) => {
            if (this.client !== client || err || !tools) return;
            this.tools = tools;
            this.opts.changed();
          },
        },
      },
    });
    client.onclose = () => {
      if (this.client !== client) return;
      this.session = undefined;
      if (this.state === "ready") this.set("disconnected");
    };
    client.onerror = () => {};
    let transport: StdioClientTransport | StreamableHTTPClientTransport;
    if (c.url) {
      transport = new StreamableHTTPClientTransport(new URL(c.url), { requestInit: { headers: c.headers ?? {} } });
    } else {
      const { env, dropped } = serverEnv(c.env, this.opts.scope);
      this.dropped = dropped;
      const cwd = c.cwd ?? this.opts.cwd;
      const stdio = new StdioClientTransport({ ...launch(c.command!, c.args ?? [], env, cwd ?? process.cwd()), cwd, stderr: "pipe" });
      this.stderr = "";
      this.stderrCut = false;
      stdio.stderr?.on("data", (d: Buffer) => {
        const text = this.stderr + d.toString("utf8");
        this.stderrCut ||= text.length > STDERR_TAIL;
        this.stderr = text.slice(-STDERR_TAIL);
      });
      transport = stdio;
    }
    this.session = { client, transport };
    await within(client.connect(transport), seconds(c.timeouts?.connectSec, 30), "connect", () => {});
    if (this.state === "closed") await within(client.close(), CLOSE_MS, "close", () => {}).catch(() => {});
  }

  /** Call a tool. Never retried: a call that may have reached the server is not sent again. */
  async call(tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<CallResult> {
    if (this.state !== "ready" || !this.client) await this.connect();
    this.ensureOpen();
    const client = this.client!;
    const callMs = seconds(this.config.timeouts?.callSec, 300);
    try {
      return (await client.callTool(
        { name: tool, arguments: args },
        { signal, timeout: callMs, resetTimeoutOnProgress: true, maxTotalTimeout: Math.max(callMs, CALL_CAP_MS), onprogress: () => {} },
      )) as CallResult;
    } catch (err) {
      if (signal.aborted) throw new ToolError("Cancelled: the user interrupted.");
      if (err instanceof SdkError && err.code === SdkErrorCode.RequestTimeout)
        throw new ToolError(`The MCP server ${this.name} did not answer within ${callMs / 1000} s; the call was cancelled.`);
      if (err instanceof SdkError && (err.code === SdkErrorCode.ConnectionClosed || err.code === SdkErrorCode.NotConnected))
        throw new ToolError(`The MCP server ${this.name} disconnected during the call; it may or may not have run. Check before calling it again.`);
      throw new ToolError(`The MCP server ${this.name} returned an error: ${this.mask(message(err))}`);
    }
  }

  /** Close for good: the process ends (stdio) or the session is closed (HTTP), within 5 s. */
  async close(): Promise<void> {
    if (this.closing) return this.closing;
    this.state = "closed";
    this.tools = [];
    const teardown = Promise.allSettled([this.drop(), this.pending]).then(() => {});
    this.closing = within(teardown, CLOSE_MS, "close", () => {}).catch(() => {});
    try {
      this.opts.changed();
    } finally {
      await this.closing;
    }
  }

  private async drop(): Promise<void> {
    if (!this.session) return;
    const { client, transport } = this.session;
    this.session = undefined;
    // During version negotiation the SDK probes the server before attaching the transport to the client.
    const target = client.transport ? client : transport;
    await within(target.close(), CLOSE_MS, "close", () => {}).catch(() => {});
  }

  private set(state: McpState): void {
    this.state = state;
    this.opts.changed();
  }
}

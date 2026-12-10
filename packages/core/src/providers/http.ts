// HTTP for the fetch-based providers: retries before the first byte, an idle timeout, SSE parsing, errors.
import http from "node:http";
import type { SampleContext } from "../provider.js";

export interface HttpOptions {
  /** Provider name, used in errors (never the URL, which may be private). */
  provider: string;
  baseURL: string;
  apiKey?: string;
  headers?: Record<string, string>;
  /** Retries after a failed connect, 408, 409, 429 or 5xx, before anything streamed. Default 3. */
  maxRetries?: number;
  /** First backoff step; doubles each retry, capped at 8 s, with jitter. Default 500 ms. */
  retryBaseMs?: number;
  /** Abort a stream that sends nothing for this long. Default 120 s. */
  idleTimeoutMs?: number;
}

/** A failed model call. `status` is the HTTP status, absent when nothing came back. */
export class ProviderError extends Error {
  readonly provider: string;
  readonly status?: number;
  readonly code?: string;
  constructor(provider: string, message: string, info: { status?: number; code?: string } = {}) {
    super(`${provider}: ${message}`);
    this.name = "ProviderError";
    this.provider = provider;
    this.status = info.status;
    this.code = info.code;
  }
}

const PROXY_VARS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];
let proxyOn = process.env.NODE_USE_ENV_PROXY === "1" || process.execArgv.includes("--use-env-proxy");

/**
 * Route fetch() through HTTPS_PROXY / HTTP_PROXY (honouring NO_PROXY), as Node does with NODE_USE_ENV_PROXY=1.
 * Uses Node's own http.setGlobalProxyFromEnv() where it exists (Node 24+); returns whether a proxy is now in use.
 * It changes process-wide state, so it is for applications (the CLI) to call, not for the kernel.
 */
export function useEnvProxy(env: NodeJS.ProcessEnv = process.env): boolean {
  if (proxyOn) return true;
  const set = (http as unknown as { setGlobalProxyFromEnv?: (env?: NodeJS.ProcessEnv) => unknown }).setGlobalProxyFromEnv;
  if (!PROXY_VARS.some((v) => env[v]) || typeof set !== "function") return false;
  set(env);
  return (proxyOn = true);
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setTimeout(() => (signal.removeEventListener("abort", stop), resolve()), ms);
    const stop = () => (clearTimeout(t), reject(signal.reason));
    signal.addEventListener("abort", stop, { once: true });
  });

/** Seconds or an HTTP date in retry-after (or retry-after-ms), as milliseconds. */
function retryAfter(res: Response): number | undefined {
  const ms = Number(res.headers.get("retry-after-ms"));
  if (ms > 0) return ms;
  const h = res.headers.get("retry-after");
  if (!h) return undefined;
  const s = Number(h);
  if (Number.isFinite(s)) return Math.max(0, s * 1000);
  const at = Date.parse(h);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/** The error message and code in a JSON error body ({error: {message, code}} and variants), else the text. */
async function errorOf(opts: HttpOptions, res: Response): Promise<ProviderError> {
  const text = (await res.text().catch(() => "")).trim();
  let message = text.slice(0, 500) || res.statusText || "request failed";
  let code: string | undefined;
  try {
    const j = JSON.parse(text);
    const e = j.error ?? j;
    if (typeof e === "string") message = e;
    else if (typeof e?.message === "string") message = e.message;
    if (typeof e?.code === "string") code = e.code;
    else if (typeof e?.type === "string") code = e.type;
  } catch {
    // not JSON: keep the text
  }
  return new ProviderError(opts.provider, `${res.status} ${message}`, { status: res.status, code });
}

function connectError(opts: HttpOptions, err: unknown): ProviderError {
  const cause = (err as { cause?: { code?: string; message?: string } }).cause;
  const why = cause?.code ?? cause?.message ?? (err instanceof Error ? err.message : String(err));
  const hint =
    !proxyOn && PROXY_VARS.some((v) => process.env[v])
      ? " — a proxy is set (HTTPS_PROXY) but Node's fetch ignores it; run with NODE_USE_ENV_PROXY=1"
      : "";
  return new ProviderError(opts.provider, `cannot connect (${why})${hint}`, { code: cause?.code });
}

const retryableStatus = (s: number) => s === 408 || s === 409 || s === 429 || s >= 500;

/**
 * Send a request and return the response once it is OK. Connection failures and retryable statuses are
 * retried with capped, jittered backoff (honouring retry-after up to a minute), and each retry is announced
 * with a `retry` event. Nothing is retried once a response is accepted, so streamed output is never repeated.
 */
export async function send(opts: HttpOptions, path: string, init: { method?: string; body?: unknown }, ctx: Pick<SampleContext, "signal" | "emit">): Promise<Response> {
  const attempts = 1 + (opts.maxRetries ?? 3);
  const url = opts.baseURL.replace(/\/+$/, "") + path;
  const headers: Record<string, string> = { accept: "application/json, text/event-stream", ...opts.headers };
  if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  for (let attempt = 1; ; attempt++) {
    let res: Response | undefined;
    let failure: ProviderError;
    let wait: number | undefined;
    try {
      res = await fetch(url, { method: init.method ?? "POST", headers, body: init.body === undefined ? undefined : JSON.stringify(init.body), signal: ctx.signal });
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      failure = connectError(opts, err);
    }
    if (res) {
      if (res.ok) return res;
      failure = await errorOf(opts, res);
      // A spent quota or a long cool-down won't clear within a retry budget.
      if (!retryableStatus(res.status) || failure.code === "insufficient_quota") throw failure;
      wait = retryAfter(res);
      if (wait !== undefined && wait > 60_000) throw failure;
    }
    if (attempt >= attempts) throw failure!;
    const base = Math.min(8000, (opts.retryBaseMs ?? 500) * 2 ** (attempt - 1));
    const delay = wait ?? base * (0.5 + Math.random() / 2);
    ctx.emit({ type: "retry", reason: `retrying (${attempt + 1}/${attempts}) after ${failure!.message.replace(`${opts.provider}: `, "")}` });
    await sleep(delay, ctx.signal);
  }
}

export interface SSEEvent {
  event?: string;
  data: string;
}

/**
 * Server-sent events from a response body. Ends at the end of the body or at `data: [DONE]`. Aborts with
 * a ProviderError if nothing arrives for idleTimeoutMs.
 */
export async function* events(opts: HttpOptions, res: Response, signal: AbortSignal): AsyncGenerator<SSEEvent> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const idle = opts.idleTimeoutMs ?? 120_000;
  let buf = "";
  let event: string | undefined;
  let data: string[] = [];
  const onAbort = () => reader.cancel().catch(() => {});
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stalled = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ProviderError(opts.provider, `the stream stalled (nothing for ${Math.round(idle / 1000)} s)`)), idle);
      });
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await Promise.race([reader.read(), stalled]);
      } catch (err) {
        if (signal.aborted) throw signal.reason;
        if (err instanceof ProviderError) throw err;
        const cause = (err as { cause?: { code?: string } }).cause?.code ?? (err instanceof Error ? err.message : String(err));
        throw new ProviderError(opts.provider, `the stream broke off (${cause})`);
      } finally {
        clearTimeout(timer);
      }
      if (signal.aborted) throw signal.reason;
      buf += chunk.done ? decoder.decode() + "\n\n" : decoder.decode(chunk.value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        if (line === "") {
          if (data.length) {
            const ev = { ...(event ? { event } : {}), data: data.join("\n") };
            if (ev.data === "[DONE]") return;
            yield ev;
          }
          event = undefined;
          data = [];
        } else if (line.startsWith("data:")) data.push(line.slice(line[5] === " " ? 6 : 5));
        else if (line.startsWith("event:")) event = line.slice(6).trim();
        // ":" comments, id: and retry: are ignored
      }
      if (chunk.done) return;
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.cancel().catch(() => {});
  }
}

/** Parse one SSE data payload, with a clear error if the server sent something else. */
export function json<T>(opts: HttpOptions, data: string): T {
  try {
    return JSON.parse(data) as T;
  } catch {
    throw new ProviderError(opts.provider, `unexpected stream data: ${data.slice(0, 200)}`);
  }
}

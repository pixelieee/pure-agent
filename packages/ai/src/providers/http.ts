// HTTP for the OpenAI-style providers: keep-alive connections, retries before the first byte, an idle
// timeout, SSE parsing, errors. Requests go through node:http(s) rather than fetch(): fetch gives up on a
// connection after a fixed 10 s, and a cold TLS connection through a proxy or VPN can take longer than that.
import http from "node:http";
import https from "node:https";
import { Readable, type Duplex } from "node:stream";
import tls from "node:tls";
import type { SampleContext } from "../provider.js";
import { wellFormed } from "../well-formed.js";
import { ContextOverflowError, ProviderError, isTransientCode, isTransientStatus, overflowOf } from "./errors.js";
import { cutTo, inTurn, keyRemover, type Clean } from "./redact.js";
import { addressRemover } from "./redact-address.js";

export interface HttpOptions {
  /** Provider name, used in errors (never the URL, which may be private). */
  provider: string;
  baseURL: string;
  apiKey?: string;
  headers?: Record<string, string>;
  /**
   * Retries of one request, before anything streamed. Default 10 after a dropped connection or a 408, 409, 429 or 5xx,
   * 3 when the host can't be reached, 10 in all. After no answer it is 2 at most.
   */
  maxRetries?: number;
  /** First backoff step; doubles each retry, capped at 8 s, with jitter. Default 500 ms. */
  retryBaseMs?: number;
  /**
   * Give up on a request that gets nothing back for this long: no response after it was sent, or a pause in the
   * stream. Default 60 s for api.openai.com (it sends something every few seconds, reasoning included), else
   * 120 s (a gateway may say nothing until the model's first token).
   */
  idleTimeoutMs?: number;
  /** Give up on a connection (TCP, proxy tunnel and TLS) after this long. Default 30 s. */
  connectTimeoutMs?: number;
}

/** The host that requests go to, undefined for a base URL that is none. */
export function hostOf(opts: HttpOptions): string | undefined {
  try {
    return new URL(opts.baseURL).hostname;
  } catch {
    return undefined;
  }
}

/** OpenAI's own API: during a long reasoning step its longest pause between events was measured at 5 s. */
const OPENAI_HOST = "api.openai.com";

/** The prompt_cache_key for a request, on OpenAI's own API, where it is known to be accepted (64 characters at most). */
export function promptCacheKey(opts: HttpOptions, key: string | undefined): { prompt_cache_key?: string } {
  return key && hostOf(opts) === OPENAI_HOST ? { prompt_cache_key: key.slice(0, 64) } : {};
}

/** How long a request may get nothing back (see HttpOptions.idleTimeoutMs). */
export function idleTimeout(opts: HttpOptions): number {
  return opts.idleTimeoutMs ?? (hostOf(opts) === OPENAI_HOST ? 60_000 : 120_000);
}

const PROXY_VARS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];
let proxyOn = process.env.NODE_USE_ENV_PROXY === "1" || process.execArgv.includes("--use-env-proxy");

/**
 * Route requests through HTTPS_PROXY / HTTP_PROXY (honouring NO_PROXY), as Node does with NODE_USE_ENV_PROXY=1.
 * Uses Node's own http.setGlobalProxyFromEnv() where it exists (Node 24+); returns whether a proxy is now in use.
 * It changes process-wide state, so it is for applications (the CLI) to call, not for the kernel.
 */
export function useEnvProxy(env: NodeJS.ProcessEnv = process.env): boolean {
  if (proxyOn) return true;
  const set = (http as unknown as { setGlobalProxyFromEnv?: (env?: NodeJS.ProcessEnv) => unknown }).setGlobalProxyFromEnv;
  if (!PROXY_VARS.some((v) => env[v]) || typeof set !== "function") return false;
  set(env);
  agents.clear();
  return (proxyOn = true);
}

/** Request options, with a callback that gets the connection opened for the request while it is still being set up. */
interface RequestOptions extends https.RequestOptions {
  onConnecting?: (socket: Duplex) => void;
}

/** Keep-alive agents, one per protocol, so a warm connection serves the next request; and those that open a new one each time. */
const agents = new Map<string, http.Agent>();
function agentFor(protocol: string, keepAlive: boolean): http.Agent {
  const key = keepAlive ? protocol : `${protocol} new`;
  let agent = agents.get(key);
  if (!agent) {
    // proxyEnv: Node's own proxy support for agents (Node 22.21+ and 24.5+); ignored before that.
    const options = { keepAlive, ...(proxyOn ? { proxyEnv: process.env } : {}) };
    agent = protocol === "http:" ? new http.Agent(options) : new https.Agent(options);
    // Through a proxy, Node hands a request its socket only once the tunnel and TLS are up. Pass it on at once.
    const connect = agent.createConnection.bind(agent);
    agent.createConnection = (options, callback) => {
      const socket = connect(options, callback);
      if (socket) (options as RequestOptions).onConnecting?.(socket);
      return socket;
    };
    agents.set(key, agent);
  }
  return agent;
}

/** Bytes of an upload that are handed on at a time. */
const PIECE = 64 * 1024;

/**
 * One request, as a fetch Response. The connect timeout covers TCP, a proxy tunnel and TLS. The answer timeout
 * covers the wait for the response headers once the request is sent: a connection that died on the way (often
 * one kept alive through a proxy) would otherwise leave the request waiting for ever.
 *
 * An interrupt or a timeout rejects at once. While a proxy tunnel is being set up the request has no socket yet,
 * and req.destroy() then reports nothing until the tunnel is up, which may be never; so give up on it here.
 *
 * An upload, a body in bytes, may be large and the line slow: its time for an answer starts anew with every piece that
 * leaves. It gets a connection of its own, as one kept alive may be dead already, which shows only once all is sent.
 * `onOpen`: the connection is up, and the host may get the request from now on.
 */
function request(
  url: URL,
  init: { method: string; headers: Record<string, string>; body?: string | Uint8Array; onOpen?: () => void },
  signal: AbortSignal,
  connectTimeoutMs: number,
  answerTimeoutMs: number,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const lib = url.protocol === "http:" ? http : https;
    let answer: ReturnType<typeof setTimeout> | undefined;
    let connecting: Duplex | undefined;
    let over = false;
    const options: RequestOptions = {
      method: init.method,
      headers: init.headers,
      agent: agentFor(url.protocol, !(init.body instanceof Uint8Array)),
      signal,
      onConnecting: (socket) => (connecting = socket),
    };
    const req = lib.request(url, options, (res) => {
      settled();
      const headers = new Headers();
      for (const [k, v] of Object.entries(res.headers)) for (const x of Array.isArray(v) ? v : v === undefined ? [] : [v]) headers.append(k, x);
      const empty = res.statusCode === 204 || res.statusCode === 205 || res.statusCode === 304;
      if (empty) res.resume();
      resolve(
        new Response(empty ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), {
          status: res.statusCode ?? 0,
          statusText: res.statusMessage,
          headers,
        }),
      );
    });
    const giveUp = (err: unknown) => {
      req.destroy(err as Error);
      if (req.socket) return; // the request reports the error itself
      connecting?.destroy();
      settled();
      reject(err);
    };
    const onAbort = () => giveUp(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => giveUp(Object.assign(new Error("connect timeout"), { code: "CONNECT_TIMEOUT" })), connectTimeoutMs);
    const settled = () => {
      over = true;
      clearTimeout(timer);
      clearTimeout(answer);
      signal.removeEventListener("abort", onAbort);
    };
    const open = () => {
      clearTimeout(timer);
      init.onOpen?.();
    };
    req.on("socket", (socket) => {
      const ready = socket instanceof tls.TLSSocket ? "secureConnect" : "connect";
      // A reused keep-alive socket is ready already.
      if (!socket.connecting && (ready === "connect" || (socket as tls.TLSSocket).authorized !== undefined)) open();
      else socket.once(ready, open);
    });
    req.on("error", (err) => (settled(), reject(err)));
    req.on("close", settled);
    const seconds = Math.round(answerTimeoutMs / 1000);
    const waitForAnswer = () => {
      clearTimeout(answer);
      if (over) return;
      answer = setTimeout(
        () => giveUp(Object.assign(new Error(`no answer (nothing for ${seconds} s)`), { code: "ANSWER_TIMEOUT" })),
        answerTimeoutMs,
      );
    };
    const { body } = init;
    const upload = (bytes: Uint8Array, at: number) => {
      waitForAnswer();
      if (at >= bytes.length) req.end();
      else req.write(bytes.subarray(at, at + PIECE), (err) => err || upload(bytes, at + PIECE));
    };
    if (body instanceof Uint8Array) upload(body, 0);
    else {
      req.end(body);
      waitForAnswer();
    }
  });
}

/** The options for a model list or a transcript. Someone is waiting for it, so a dropped connection is not retried for as long as a turn's. */
export const forList = (opts: HttpOptions): HttpOptions => ({ ...opts, maxRetries: opts.maxRetries ?? RETRIES.unreachable });

/** The most that is read of a model list, in bytes: the largest ones known have about a megabyte. */
const MAX_LIST = 16 * 1024 * 1024;
/** The most that is read of an error, in characters. Its message is shown in part only. */
const MAX_ERROR = 1024 * 1024;

/**
 * The endpoint's model list (`GET /models`), parsed. Throws a ProviderError also when the answer is too large, or is something else.
 */
export async function modelList<T>(opts: HttpOptions, signal: AbortSignal): Promise<T> {
  const res = await send(forList(opts), "/models", { method: "GET" }, { signal, emit: () => {} });
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    // Leaving the loop closes the connection.
    if (size > MAX_LIST) throw new ProviderError(opts.provider, `the model list is larger than ${MAX_LIST / 1024 / 1024} MB`);
    text += decoder.decode(chunk, { stream: true });
  }
  return json<T>(opts, text + decoder.decode(), "model list");
}

/** Warm-ups in flight, by origin: a request waits for one rather than opening a second cold connection. */
const warming = new Map<string, Promise<void>>();

/** Open a connection ahead of the first model call (a GET /models whose answer is dropped), so that call starts warm. */
export function warm(opts: HttpOptions): Promise<void> {
  const origin = new URL(opts.baseURL).origin;
  const run = async () => {
    try {
      const res = await send(
        { ...opts, maxRetries: 0 },
        "/models",
        { method: "GET", warmUp: true },
        { signal: AbortSignal.timeout(60_000), emit: () => {} },
      );
      let size = 0;
      for await (const chunk of res.body ?? []) if ((size += chunk.length) > MAX_LIST) break;
    } catch {
      // only a head start: the real call reports any problem
    } finally {
      warming.delete(origin);
    }
  };
  const p = warming.get(origin) ?? run();
  warming.set(origin, p);
  return p;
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

/** Read an error response body, MAX_ERROR of it at most, with a per-chunk idle timeout, cancelling the body if it stalls or `signal` aborts. */
async function readErrorText(res: Response, idleMs: number, signal: AbortSignal): Promise<string> {
  if (!res.body) return "";
  if (signal.aborted) {
    res.body.cancel().catch(() => {});
    throw signal.reason;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => reader.cancel().catch(() => {});
  const onTimeout = () => {
    timedOut = true;
    stop();
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    for (;;) {
      timer = setTimeout(onTimeout, idleMs);
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } finally {
        clearTimeout(timer);
      }
      if (chunk.done || text.length > MAX_ERROR) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    if (!timedOut && !signal.aborted) text += decoder.decode();
  } catch {
    // A broken or cancelled error body falls back to whatever arrived (or the HTTP status text).
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    reader.cancel().catch(() => {});
  }
  if (signal.aborted) throw signal.reason;
  return text;
}

/** Takes the key and the address out of the text of an error about `model`. The address of OpenAI's own API is no secret. */
function cleaner({ apiKey, baseURL }: HttpOptions, model?: string): Clean {
  const isOpenAI = URL.canParse(baseURL) && new URL(baseURL).hostname === OPENAI_HOST;
  const withoutAddress = isOpenAI ? undefined : addressRemover(baseURL);
  return inTurn([keyRemover(apiKey), (text) => withoutAddress?.(text, model) ?? text]);
}

/** A field of an endpoint's error as text: hosts also send numbers, and objects. */
const asText = (v: unknown): string | undefined =>
  v === undefined || v === null ? undefined : typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v);

/**
 * The error for an endpoint's own error text, which may quote the key and the address: an overflow of the context window, or another
 * failure. `message` and `code` are as the endpoint sent them, of any type. `max`: how many characters to show. Both
 * are taken out before that cut, which could leave a piece of them. `retryable`: it may pass, after these retries. `model`: the one that was asked for.
 */
export function endpointError(
  opts: HttpOptions,
  message: unknown,
  info: { status?: number; code?: unknown; max?: number; retryable?: Before; model?: string } = {},
): ProviderError {
  const prefix = info.status === undefined ? "" : `${info.status} `;
  const text = asText(message) ?? "";
  const code = asText(info.code);
  // Told by the original words: a short key may be one of them.
  const overflow = overflowOf(opts.provider, info.status, prefix + text.slice(0, info.max), code);
  const clean = cleaner(opts, info.model);
  const said = prefix + cutTo(clean(text), info.max);
  const shown = { status: info.status, code: code && clean(code) };
  if (overflow) return new ContextOverflowError(opts.provider, said, { ...shown, tokens: overflow.tokens, limit: overflow.limit });
  return new ProviderError(opts.provider, said, { ...shown, ...(info.retryable && { retryable: true, ...info.retryable }) });
}

/**
 * The error that an endpoint reports inside the stream of `res`. What would be retried as a status before the stream
 * is `retryable` here too: the agent loop sends the turn again.
 */
export function streamError(opts: HttpOptions, res: Response, error: { message?: unknown; code?: unknown; type?: unknown }): ProviderError {
  const { message, code, type } = error;
  const transient = code !== "insufficient_quota" && (isTransientCode(code) || isTransientCode(type));
  const { before = { retries: 0, timeouts: 0 }, model } = accepted.get(res) ?? {};
  return endpointError(opts, message || "the stream reported an error", { code: code ?? type, retryable: transient ? before : undefined, model });
}

/** The error message and code in a JSON error body ({error: {message, code}} and variants, Gemini's in an array), else the text. */
async function errorOf(opts: HttpOptions, res: Response, signal: AbortSignal, model?: string): Promise<ProviderError> {
  const text = (await readErrorText(res, idleTimeout(opts), signal)).trim();
  let message = text || res.statusText || "request failed";
  let max: number | undefined = 500;
  let code: string | undefined;
  try {
    const body = JSON.parse(text);
    const j = Array.isArray(body) ? body[0] : body;
    const e = j?.error ?? j;
    const own = typeof e === "string" ? e : e?.message;
    if (typeof own === "string") [message, max] = [own, undefined];
    if (typeof e?.code === "string") code = e.code;
    else if (typeof e?.type === "string") code = e.type;
  } catch {
    // not JSON: keep the text
  }
  return endpointError(opts, message, { status: res.status, code, max, model });
}

function connectError(opts: HttpOptions, err: unknown, before: Before): ProviderError {
  // Sent, then nothing came back: the request was not answered, so sending it again is safe.
  if ((err as { code?: string }).code === "ANSWER_TIMEOUT")
    return new ProviderError(opts.provider, (err as Error).message, { code: "ANSWER_TIMEOUT", retryable: true, ...before });
  const cause = (err as { cause?: { code?: string; message?: string } }).cause ?? (err as { code?: string; message?: string });
  const why = cause?.code ?? cleaner(opts)(cause?.message ?? (err instanceof Error ? err.message : String(err)));
  const hint =
    !proxyOn && PROXY_VARS.some((v) => process.env[v])
      ? " — a proxy is set (HTTPS_PROXY) but this Node ignores it; run with NODE_USE_ENV_PROXY=1"
      : "";
  return new ProviderError(opts.provider, `cannot connect (${why})${hint}`, {
    code: cause?.code,
    retryable: TRANSIENT.has(cause?.code ?? ""),
    ...before,
  });
}

/** Connection failures that a busy endpoint or network causes and that clear; not a wrong host or a refused port. */
const TRANSIENT = new Set(["ECONNRESET", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);

/**
 * Default retries of one request, by failure. `dropped` (TRANSIENT) and `busy` (an error status) ride out about 40 s of
 * a bad network or a busy endpoint. After a `timeout` the request has already waited a minute or two. `unreachable`: a
 * wrong host or a refused port, which waiting seldom helps.
 */
const RETRIES = { dropped: 10, busy: 10, timeout: 2, unreachable: 3 };

/** The retries of a request so far, and how many of them followed no answer: the fields of ProviderError. */
type Before = { retries: number; timeouts: number };
/** What it took to get a response, and the model that was asked for: for the errors of its stream. */
const accepted = new WeakMap<Response, { before: Before; model?: string }>();

/**
 * Send a request, with `body` as JSON or `form` as multipart, and return the response once it is OK. A form is large and
 * what the host does with it is paid for, so it goes out again only when the host can't have worked on it: no connection,
 * a 429 or a 503. This is the layer that retries a request until a response is accepted: connection failures and retryable statuses, with capped, jittered backoff (honouring retry-after up to
 * a minute), each announced with a `retry` event. After that the agent loop is (packages/core/src/retry.ts): it sends
 * the turn again when the stream breaks off. A `retryable` error says how many retries were made here (`retries`,
 * `timeouts`), and the loop counts them as its own, so it does not start them over.
 */
export async function send(
  opts: HttpOptions,
  path: string,
  init: { method?: string; body?: unknown; form?: FormData; warmUp?: boolean },
  ctx: Pick<SampleContext, "signal" | "emit">,
): Promise<Response> {
  const { model } = (init.body ?? {}) as { model?: string };
  const total = opts.maxRetries ?? RETRIES.dropped;
  const failures = { dropped: 0, busy: 0, timeout: 0, unreachable: 0 };
  const url = new URL(opts.baseURL.replace(/\/+$/, "") + path);
  const headers: Record<string, string> = { accept: "application/json, text/event-stream", ...opts.headers };
  if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  // The form as bytes: a retry sends the same ones, and their count is known.
  const form = init.form && new Response(init.form);
  const bytes = form && new Uint8Array(await form.arrayBuffer());
  if (bytes) {
    headers["content-type"] = form.headers.get("content-type")!;
    headers["content-length"] = String(bytes.length);
  }
  // A warm-up in flight: its connection, once open, serves this request. An interrupt still stops the wait.
  const warmUp = init.warmUp ? undefined : warming.get(url.origin);
  if (warmUp)
    await new Promise<void>((resolve, reject) => {
      const stop = () => reject(ctx.signal.reason);
      if (ctx.signal.aborted) return stop();
      ctx.signal.addEventListener("abort", stop, { once: true });
      void warmUp.then(() => (ctx.signal.removeEventListener("abort", stop), resolve()));
    });
  for (let attempt = 1; ; attempt++) {
    let res: Response | undefined;
    let failure: ProviderError;
    let wait: number | undefined;
    let open = false;
    const before = { retries: attempt - 1, timeouts: failures.timeout };
    try {
      const body = init.body === undefined ? bytes : JSON.stringify(wellFormed(init.body));
      const sent = { method: init.method ?? "POST", headers, body, onOpen: () => void (open = true) };
      res = await request(url, sent, ctx.signal, opts.connectTimeoutMs ?? 30_000, idleTimeout(opts));
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      failure = connectError(opts, err, before);
    }
    if (res) {
      if (res.ok) {
        accepted.set(res, { before, model });
        return res;
      }
      failure = await errorOf(opts, res, ctx.signal, model);
      // A spent quota or a long cool-down won't clear within a retry budget.
      if (!isTransientStatus(res.status) || failure.code === "insufficient_quota") throw failure;
      wait = retryAfter(res);
      if (wait !== undefined && wait > 60_000) throw failure;
    }
    if (form && (res ? res.status !== 429 && res.status !== 503 : open)) throw failure!;
    const kind = res ? "busy" : failure!.code === "ANSWER_TIMEOUT" ? "timeout" : failure!.retryable ? "dropped" : "unreachable";
    const limit = kind === "timeout" ? Math.min(RETRIES.timeout, total) : (opts.maxRetries ?? RETRIES[kind]);
    const left = Math.min(limit - failures[kind]++, total - (attempt - 1));
    if (left <= 0) throw failure!;
    const base = Math.min(8000, (opts.retryBaseMs ?? 500) * 2 ** (attempt - 1));
    const delay = wait ?? base * (0.5 + Math.random() / 2);
    ctx.emit({ type: "retry", reason: `retrying (${attempt + 1}/${attempt + left}) after ${failure!.message.replace(`${opts.provider}: `, "")}` });
    await sleep(delay, ctx.signal);
  }
}

export interface SSEEvent {
  event?: string;
  data: string;
}

/**
 * Server-sent events from a response body. Ends at the end of the body or at `data: [DONE]`. Aborts with
 * a ProviderError if nothing arrives for the idle timeout (see idleTimeout). `complete`, when given, is asked at the end (with
 * whether it came at `[DONE]`) whether the protocol said the response was over: a stream that ended without
 * that is a ProviderError, as one that broke off is, not a shorter answer. All three are `retryable`: the agent
 * loop sends the turn again, as it does when an Anthropic stream fails midway.
 */
export async function* events(
  opts: HttpOptions,
  res: Response,
  signal: AbortSignal,
  complete?: (done: boolean) => boolean,
): AsyncGenerator<SSEEvent> {
  const before = accepted.get(res)?.before;
  const end = (done: boolean) => {
    if (signal.aborted) throw signal.reason;
    if (complete && !complete(done))
      throw new ProviderError(opts.provider, "the stream ended before the response was complete", { retryable: true, ...before });
  };
  if (signal.aborted) {
    res.body?.cancel().catch(() => {});
    throw signal.reason;
  }
  if (!res.body) return end(false);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const idle = idleTimeout(opts);
  let buf = "";
  let event: string | undefined;
  let data: string[] = [];
  const onAbort = () => reader.cancel().catch(() => {});
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stalled = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new ProviderError(opts.provider, `the stream stalled (nothing for ${Math.round(idle / 1000)} s)`, {
                code: "STREAM_STALLED",
                retryable: true,
                ...before,
              }),
            ),
          idle,
        );
      });
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await Promise.race([reader.read(), stalled]);
      } catch (err) {
        if (signal.aborted) throw signal.reason;
        if (complete?.(false)) return;
        if (err instanceof ProviderError) throw err;
        const cause = (err as { cause?: { code?: string } }).cause?.code ?? (err instanceof Error ? err.message : String(err));
        throw new ProviderError(opts.provider, `the stream broke off (${cause})`, { retryable: true, ...before });
      } finally {
        clearTimeout(timer);
      }
      if (signal.aborted) throw signal.reason;
      buf += chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        if (line === "") {
          if (data.length) {
            const ev = { ...(event ? { event } : {}), data: data.join("\n") };
            if (ev.data === "[DONE]") return end(true);
            yield ev;
          }
          event = undefined;
          data = [];
        } else if (line.startsWith("data:")) data.push(line.slice(line[5] === " " ? 6 : 5));
        else if (line.startsWith("event:")) event = line.slice(6).trim();
        // ":" comments, id: and retry: are ignored
      }
      if (chunk.done) {
        const tail = buf.replace(/\r$/, "");
        if (tail.startsWith("data:")) data.push(tail.slice(tail[5] === " " ? 6 : 5));
        if (data.length) {
          const payload = data.join("\n");
          if (payload === "[DONE]") return end(true);
          // An event at EOF without a terminating blank line: yield it if complete JSON (e.g. final usage
          // or error chunk), otherwise treat the cut-off payload as an incomplete stream rather than bad JSON.
          let parsed = false;
          try {
            JSON.parse(payload);
            parsed = true;
          } catch {
            // truncated payload at EOF
          }
          if (parsed) yield { ...(event ? { event } : {}), data: payload };
        }
        return end(false);
      }
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.cancel().catch(() => {});
  }
}

/** Parse what the server sent as JSON (one SSE data payload, or `what`), with a clear error if it is something else. */
export function json<T>(opts: HttpOptions, data: string, what = "stream data"): T {
  try {
    return JSON.parse(data) as T;
  } catch {
    throw new ProviderError(opts.provider, `unexpected ${what}: ${cutTo(cleaner(opts)(data), 200)}`);
  }
}

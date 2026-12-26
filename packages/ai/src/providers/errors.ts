// Provider errors: ProviderError, and the kind the agent acts on: the request did not fit the context window.

/**
 * A failed model call. `status` is the HTTP status, absent when nothing came back. `retryable`: the failure is
 * transient, and the agent loop may send the turn again. Then `retries` says how often the provider has already sent
 * the request again itself, and `timeouts` how many of those followed a request that got no answer. The agent loop
 * counts both against its own limits, so the two do not multiply.
 */
export class ProviderError extends Error {
  readonly provider: string;
  readonly status?: number;
  readonly code?: string;
  readonly retryable?: boolean;
  readonly retries?: number;
  readonly timeouts?: number;
  constructor(
    provider: string,
    message: string,
    info: { status?: number; code?: string; retryable?: boolean; retries?: number; timeouts?: number } = {},
  ) {
    super(`${provider}: ${message}`);
    this.name = "ProviderError";
    this.provider = provider;
    this.status = info.status;
    this.code = info.code;
    if (info.retryable) this.retryable = true;
    if (info.retries) this.retries = info.retries;
    if (info.timeouts) this.timeouts = info.timeouts;
  }
}

/**
 * The request did not fit the model's context window. Thrown by every provider for its own wire format, so the
 * agent can compact and retry instead of failing. `tokens` and `limit` are set when the API reported them.
 */
export class ContextOverflowError extends ProviderError {
  readonly tokens?: number;
  readonly limit?: number;
  constructor(provider: string, message: string, info: { status?: number; code?: string; tokens?: number; limit?: number } = {}) {
    super(provider, message, info);
    this.name = "ContextOverflowError";
    this.tokens = info.tokens;
    this.limit = info.limit;
  }
}

/** An HTTP status that may pass: the endpoint is busy or in trouble. */
export const isTransientStatus = (status: number): boolean => status === 408 || status === 409 || status === 429 || status >= 500;

/** How APIs name the same in an error inside a stream, where there is no status any more. A spent quota is not among them. */
const TRANSIENT_CODES = new Set([
  "server_error",
  "internal_error",
  "internal_server_error",
  "api_error",
  "overloaded",
  "overloaded_error",
  "engine_overloaded_error",
  "server_is_overloaded",
  "service_unavailable",
  "slow_down",
  "rate_limit_error",
  "rate_limit_exceeded",
]);

/** Whether the code or type of an error in a stream, as the endpoint sent it, says that it may pass. Some hosts send a status. */
export const isTransientCode = (code: unknown): boolean =>
  typeof code === "string" && !/^\d+$/.test(code) ? TRANSIENT_CODES.has(code) : /^\d{3}$/.test(String(code)) && isTransientStatus(Number(code));

export const isContextOverflow = (err: unknown): err is ContextOverflowError => err instanceof ContextOverflowError;

/** How APIs say a request is too long: Anthropic, OpenAI, and OpenAI-compatible hosts (MiniMax, Kimi, ...). */
const PATTERNS = [
  /prompt is too long/i,
  /exceeds the context window/i,
  /maximum context length/i,
  /context[_ ]length[_ ]exceeded/i,
  /context window exceeds limit/i,
  /exceeded model token limit/i,
  /input (?:length|tokens?) (?:exceeds?|is too long)/i,
  /too many tokens/i,
  /token limit exceeded/i,
  /reduce the length of the (?:messages|input|prompt)/i,
];
const CODES = new Set(["context_length_exceeded", "request_too_large", "context_window_exceeded", "string_above_max_length"]);
/** Limits on rate or spend share words with overflow ("too many tokens per minute"): never an overflow. */
const NOT = /rate[ _-]?limit|per (?:minute|min|day)|\b[TR]PM\b|quota|too many requests/i;

const num = (s: string) => Number(s.replace(/,/g, ""));

/** The request size and the limit, when the message gives them. */
function sizes(message: string): { tokens?: number; limit?: number } {
  const gt = /(\d[\d,]*)\s*tokens?\s*>\s*(\d[\d,]*)/i.exec(message);
  if (gt) return { tokens: num(gt[1]!), limit: num(gt[2]!) };
  const openai = /maximum context length is (\d[\d,]*) tokens?[\s\S]*?(?:resulted in|requested|you requested) (\d[\d,]*) tokens?/i.exec(message);
  if (openai) return { tokens: num(openai[2]!), limit: num(openai[1]!) };
  return {};
}

/**
 * The overflow error for an API error, or undefined when it is another error. `status` 413 counts only with
 * `strict413` (Anthropic, whose 413 means the request is too large). Exported so a custom provider can use it.
 */
export function overflowOf(
  provider: string,
  status: number | undefined,
  message: string,
  code?: string,
  opts: { strict413?: boolean } = {},
): ContextOverflowError | undefined {
  if (status === 429 || NOT.test(message)) return undefined;
  const hit = (code !== undefined && CODES.has(code)) || PATTERNS.some((p) => p.test(message)) || (opts.strict413 === true && status === 413);
  if (!hit) return undefined;
  return new ContextOverflowError(provider, message, { status, code, ...sizes(message) });
}

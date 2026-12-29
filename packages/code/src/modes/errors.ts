// Errors from a run, in words the user can act on: which variable or host to check, and what to try.
import { anthropicFailure, type Env, isContextOverflow, ProviderError } from "@pure-agent/ai";
import { legacyAliasSource } from "../config/credentials.js";
import { apiHost, suggestCompat } from "../config/endpoint.js";
import type { ModeContext } from "./context.js";

const FIX_CREDENTIALS = "set ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN), or run `ant auth login`";
/** With no provider set up, Anthropic is only the one that is left; with OpenAI's key set, the settings or a flag chose it. */
const otherProviders = (env: Env) =>
  env.OPENAI_API_KEY
    ? "or use OpenAI, whose key is set: `-P openai`"
    : "for another provider, set OPENAI_API_KEY or run `pure` in a terminal, which asks for one";

/** A 400 that means the conversation outgrew the model, from a provider of the user's that does not type it. */
const TOO_LONG = /context_length_exceeded|context (window|length)|maximum context|prompt is too long|input (is )?too long/i;

/**
 * A failure that may go away on its own: rate limits, overload, server errors, a dropped connection, a stream that
 * broke off. `pure` exits 75 for these, so a script can retry later. Bad keys, bad requests, quota and a
 * conversation that no longer fits are not.
 */
export function isTransient(err: unknown): boolean {
  if (isContextOverflow(err)) return false;
  const e = err as { retryable?: boolean; status?: unknown; code?: unknown; cause?: { code?: unknown }; message?: string };
  if (e?.code === "insufficient_quota") return false;
  const kind = anthropicFailure(err);
  if (kind === "connection" || kind === "rate_limit") return true;
  if (kind === "authentication" || kind === "bad_request" || kind === "no_credentials") return false;
  if (typeof e?.status === "number") return e.status === 408 || e.status === 409 || e.status === 425 || e.status === 429 || e.status >= 500;
  if (err instanceof ProviderError) return true; // nothing came back: the connection failed
  if (e?.retryable) return true;
  const code = String(e?.code ?? e?.cause?.code ?? "");
  return (
    /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|UND_ERR_\w+)$/.test(code) ||
    /fetch failed|socket hang up|network/i.test(e?.message ?? "")
  );
}

export function describeError(
  ctx: Pick<ModeContext, "session" | "interactive" | "credentials" | "compat">,
  err: unknown,
  env: Env = process.env,
): string {
  const { interactive, credentials } = ctx;
  const own = ctx.session.providers?.[ctx.session.providerName];
  const displayKey = (key: string | undefined) => (key ? (legacyAliasSource(env, key) ?? key) : undefined);
  const status = (err as { status?: number })?.status;
  if (isContextOverflow(err) || (status === 400 && TOO_LONG.test((err as Error).message)))
    return `the conversation no longer fits ${ctx.session.model}'s context window${interactive ? " — /compact with a focus, or /new to start over" : ""} (${(err as Error).message})`;
  if (err instanceof ProviderError) {
    // Your own provider names its key variable, or has none (a local server); the built-in ones use OPENAI_API_KEY.
    const spec = ctx.session.providers?.[err.provider];
    const key = spec ? displayKey(spec.keyEnv) : "OPENAI_API_KEY";
    if ((err.status === 401 || err.status === 403) && key) return `${err.message} — check ${key}`;
    if (err.status === 404 && /model/i.test(err.message) && interactive) return `${err.message} — /model lists the models`;
    return err.message;
  }
  // Name the host, so a wrong ANTHROPIC_BASE_URL is obvious. The user's own provider goes by its name: its URL is not shown.
  const host = own ? `the ${ctx.session.providerName} provider` : apiHost();
  const kind = anthropicFailure(err);
  const { message } = err as Error;
  if (kind === "authentication") {
    const ownKey = displayKey(own?.keyEnv);
    const fix = own
      ? ownKey
        ? `check ${ownKey}`
        : "it has no keyEnv in config.json"
      : credentials === "ant profile"
        ? "the `ant auth login` profile was rejected; run `ant auth login` again"
        : credentials
          ? `check ${credentials}`
          : FIX_CREDENTIALS;
    return `authentication failed at ${host} — ${fix}`;
  }
  if (kind === "connection") return `cannot reach ${host} (${message}) — check ${own ? "its base URL" : "ANTHROPIC_BASE_URL"} and the network`;
  if (kind === "rate_limit") return "rate limited — try again shortly";
  // Another endpoint rejecting a field it doesn't know: the full request was sent.
  if (kind === "bad_request" && !own && suggestCompat(status, message, ctx.compat))
    return `API error 400 from ${host}: ${message} — this endpoint may not accept Anthropic-only fields; try --compat (or PURE_COMPAT=1)`;
  if (kind === "bad_request" || kind === "api") return `API error ${status ?? ""} from ${host}: ${message}`;
  if (kind === "no_credentials") return `no credentials for ${host} — ${FIX_CREDENTIALS}; ${otherProviders(env)}`;
  return err instanceof Error ? err.message : String(err);
}

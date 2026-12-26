// Whether a provider can be reached with its key: its model list is asked for, and a failure is put into one of a few
// kinds that a front end can act on. For --rpc's `check_provider`.
import { AnthropicProvider, createProvider, hasKey, type CustomProviders, type Env, type Provider, type ProviderName } from "@pure-agent/ai";

/**
 * What a check found.
 * - `ok`: the provider answered with this many models.
 * - `unknown`: it gives no model list, so this says nothing about the key or the address.
 * - `no_key`: it has no key, and was not asked.
 * - `key_refused`, `wrong_address`, `no_connection`, `timed_out`, `failed`: why there is no answer; `message` has the original
 *   words, without the key and the address.
 */
export type ProviderCheck =
  | { result: "ok"; models: number }
  | { result: "unknown"; message?: string }
  | { result: "no_key" }
  | { result: "key_refused" | "wrong_address" | "no_connection" | "timed_out" | "failed"; message: string };

type Failure = Exclude<ProviderCheck["result"], "ok" | "no_key">;

/** What a check needs of the session. */
export interface CheckContext {
  env: Env;
  providers: CustomProviders;
  /** Anthropic-compatible mode. */
  compat: boolean;
}

/** How long a provider may take to answer. */
const LIMIT_MS = 15_000;
/** The most characters of a failure that are passed on: some hosts answer with a page. */
const QUOTED = 500;

const TIMEOUTS = new Set(["ANSWER_TIMEOUT", "CONNECT_TIMEOUT", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT"]);
/** There is no such host, or what listens there speaks no HTTP, or no TLS for that name. */
const WRONG_ADDRESS = /^(ENOTFOUND|EPROTO|HPE_\w+|ERR_SSL_\w+|ERR_TLS_CERT_ALTNAME_INVALID)$/;

/** The first `code` of an error or of its causes. */
function codeOf(err: unknown): string | undefined {
  let e = err as { code?: unknown; cause?: unknown } | undefined;
  for (let i = 0; i < 8 && e && typeof e === "object"; i++, e = e.cause as typeof e) if (typeof e.code === "string") return e.code;
  return undefined;
}

function kindOf(status: number | undefined, code: string | undefined, message: string): Failure {
  if (status === undefined) {
    if (code && TIMEOUTS.has(code)) return "timed_out";
    // An answer that is no JSON comes from something else than a model API, such as a web page.
    return (code && WRONG_ADDRESS.test(code)) || message.includes("unexpected model list") ? "wrong_address" : "no_connection";
  }
  // Gemini answers 400 to a key that is not valid.
  if (status === 401 || status === 403 || (status === 400 && /api[ _-]?key/i.test(message))) return "key_refused";
  // Not there: the list only, or the whole API. Only a request to a model could tell.
  if (status === 404 || status === 405 || status === 501) return "unknown";
  return status >= 300 && status < 400 ? "wrong_address" : "failed";
}

/** The base URL that a provider's requests go to, when it is not the API's own. */
function addressOf(name: ProviderName, { env, providers }: CheckContext): string | undefined {
  if (Object.hasOwn(providers, name)) return providers[name]!.baseURL;
  return name === "anthropic" ? env.ANTHROPIC_BASE_URL : env.OPENAI_BASE_URL;
}

/** `text` without the address or a part of it that may be private: its host, or its path. */
function withoutAddress(text: string, address: string | undefined): string {
  if (!address || !URL.canParse(address)) return text;
  const { host, hostname, pathname } = new URL(address);
  const parts = [address, address.replace(/\/+$/, ""), host, hostname, pathname.replace(/\/+$/, "")].filter((s) => s.length > 1);
  return parts.reduce((said, part) => said.replaceAll(part, "[address]"), text);
}

/** Ask the provider `name` for its models. Never throws; `signal` ends the wait, as a timeout does. */
export async function checkProvider(
  name: ProviderName,
  ctx: CheckContext,
  signal: AbortSignal = AbortSignal.timeout(LIMIT_MS),
): Promise<ProviderCheck> {
  if (name !== "anthropic" && !hasKey(name, ctx.env, ctx.providers)) return { result: "no_key" };
  try {
    // A client of its own: what it learns about the endpoint does not change the agent's.
    const provider: Provider = createProvider(name, ctx.env, ctx.providers) ?? new AnthropicProvider({ compat: ctx.compat });
    const models = (await provider.listModels?.(signal)) ?? [];
    return models.length ? { result: "ok", models: models.length } : { result: "unknown" };
  } catch (err) {
    if (signal.aborted) return { result: "timed_out", message: "no answer in time" };
    const { status, message } = err as { status?: number; message: string };
    const code = codeOf(err);
    const words = code && status === undefined && !message.includes(code) ? `${message} (${code})` : message;
    return { result: kindOf(status, code, message), message: withoutAddress(words, addressOf(name, ctx)).slice(0, QUOTED) };
  }
}

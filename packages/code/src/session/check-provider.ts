// Whether a provider can be reached with its key: its model list is asked for, and a failure is put into one of a few
// kinds that a front end can act on. For --rpc's `check_provider`.
import Anthropic from "@anthropic-ai/sdk";
import { AnthropicProvider, apiOf, createProvider, type CustomProviders, type Env, type Provider, type ProviderName } from "@pure-agent/ai";
import { withoutAddress } from "../common/without-address.js";
import { unusable } from "../config/providers.js";

/**
 * What a check found.
 * - `ok`: the provider gave a list of this many models. Some give it to anyone, so the key may still be wrong.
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
  /** Whether there are credentials for Anthropic; left out, they are not looked at. */
  anthropic?: boolean;
}

/** How long a provider may take to answer. */
const LIMIT_MS = 15_000;
/** The most characters of a failure that are passed on: some hosts answer with a page. */
const QUOTED = 500;

const TIMEOUTS = new Set(["ANSWER_TIMEOUT", "CONNECT_TIMEOUT", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT"]);
/** It is no address, there is no such host, or what listens there speaks no HTTP, or no TLS for that name. */
const WRONG_ADDRESS = /^(ERR_INVALID_URL|ENOTFOUND|EPROTO|HPE_\w+|ERR_SSL_\w+|ERR_TLS_CERT_ALTNAME_INVALID)$/;

/** The first `code` of an error or of its causes. */
function codeOf(err: unknown): string | undefined {
  let e = err as { code?: unknown; cause?: unknown } | undefined;
  for (let i = 0; i < 8 && e && typeof e === "object"; i++, e = e.cause as typeof e) if (typeof e.code === "string") return e.code;
  return undefined;
}

function kindOf(status: number | undefined, code: string | undefined, message: string): Failure {
  if (status === undefined) {
    if (code && TIMEOUTS.has(code)) return "timed_out";
    // An answer that is no JSON, or has no end, comes from something else than a model API, such as a web page.
    return (code && WRONG_ADDRESS.test(code)) || /unexpected model list|model list is larger/.test(message) ? "wrong_address" : "no_connection";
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

/**
 * The provider's models, asked for once: with a retry, a host that is busy or not there would seem slow. A client of its
 * own: what it learns about the endpoint does not change the agent's.
 */
async function modelsOf(name: ProviderName, { env, providers, compat }: CheckContext, signal: AbortSignal): Promise<number> {
  const once = { maxRetries: 0 };
  const provider: Provider = createProvider(name, env, providers, once) ?? new AnthropicProvider({ client: new Anthropic(once), compat });
  try {
    return (await provider.listModels?.(signal))?.length ?? 0;
  } catch (err) {
    // No JSON, or JSON of another shape.
    throw (err instanceof TypeError || err instanceof SyntaxError) && !codeOf(err) ? new Error(`${name}: unexpected model list`) : err;
  }
}

/** Ask the provider `name` for its models. Never throws; `signal` ends the wait, as a timeout does. */
export async function checkProvider(
  name: ProviderName,
  ctx: CheckContext,
  signal: AbortSignal = AbortSignal.timeout(LIMIT_MS),
): Promise<ProviderCheck> {
  const gap = unusable(name, ctx);
  if (gap?.lacks === "key") return { result: "no_key" };
  if (gap) return { result: gap.lacks === "address" ? "wrong_address" : "failed", message: `${name}: ${gap.why}` };
  const address = addressOf(name, ctx);
  if (address) {
    const url = URL.canParse(address) ? new URL(address) : undefined;
    // `localhost:9/v1` is a URL too, of the scheme `localhost`.
    if (!url || !/^https?:$/.test(url.protocol))
      return { result: "wrong_address", message: `${name}: its address must start with http:// or https://` };
    // The requests of this API's client can't have them, and its error does not say so.
    if (apiOf(name, ctx.providers) === "anthropic" && (url.username || url.password))
      return { result: "wrong_address", message: `${name}: its address can't have a user name or a password` };
  }
  try {
    const models = await modelsOf(name, ctx, signal);
    return models ? { result: "ok", models } : { result: "unknown" };
  } catch (err) {
    if (signal.aborted) return { result: "timed_out", message: "no answer in time" };
    const { status, message } = err as { status?: number; message: string };
    const code = codeOf(err);
    const words = code && status === undefined && !message.includes(code) ? `${message} (${code})` : message;
    const by = words.startsWith(`${name}: `) ? `${name}: ` : ""; // the provider's name may also be a part of its address
    const rest = words.slice(by.length);
    const shown = address ? withoutAddress(rest, address) : rest;
    const unsaid = `${name}: ${status ?? code ?? "an answer that is no model list"} (its words may hold parts of the address, so they are not shown)`;
    return { result: kindOf(status, code, message), message: (shown === undefined ? unsaid : by + shown).slice(0, QUOTED) };
  }
}

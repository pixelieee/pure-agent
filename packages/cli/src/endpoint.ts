// Where requests go and whether they can authenticate. Reads only whether variables are set, never their values.
import { loadConfig } from "@anthropic-ai/sdk/core/credentials";

type Env = Record<string, string | undefined>;

const parse = (raw: string | undefined) => {
  try {
    return raw ? new URL(raw) : undefined;
  } catch {
    return undefined;
  }
};

/** The base URL's host name, lower case, without a trailing dot; undefined when unset or invalid. */
const hostName = (env: Env) => parse(env.ANTHROPIC_BASE_URL)?.hostname.toLowerCase().replace(/\.+$/, "");
const within = (host: string, domain: string) => host === domain || host.endsWith("." + domain);

/**
 * Hosts whose own docs describe an Anthropic-compatible Messages endpoint (a subdomain matches too).
 * Only these turn compatible mode on by themselves: a gateway or proxy in front of Anthropic must keep
 * the full request.
 */
export const COMPATIBLE_HOSTS = [
  "volces.com", // Volcengine Ark, .../api/coding: https://docs.volcengine.com/docs/ark/coding-plan-personal-ai-claude-code
  "api.deepseek.com", // .../anthropic: https://api-docs.deepseek.com/guides/anthropic_api
  "api.moonshot.cn", // .../anthropic: https://platform.kimi.com/docs/guide/claude-code-kimi.md
  "open.bigmodel.cn", // .../api/anthropic: https://docs.bigmodel.cn/cn/guide/develop/claude/introduction
  "api.minimaxi.com", // .../anthropic: https://platform.minimaxi.com/docs/api-reference/text-anthropic-api
  "dashscope.aliyuncs.com", // .../apps/anthropic: https://help.aliyun.com/zh/model-studio/claude-code
];

/** True when requests go to Anthropic itself (no base URL, or an anthropic.com host). */
export function isAnthropic(env: Env = process.env): boolean {
  const host = hostName(env);
  return !env.ANTHROPIC_BASE_URL || (!!host && within(host, "anthropic.com"));
}

/**
 * Why compatible mode is on, or null when it is off: --no-compat wins, then --compat, then
 * PURE_COMPAT=1, then a base URL on a known compatible host.
 */
export function compatReason(flags: { compat?: boolean; noCompat?: boolean }, env: Env = process.env): string | null {
  if (flags.noCompat) return null;
  if (flags.compat) return "--compat";
  if (env.PURE_COMPAT === "1") return "PURE_COMPAT=1";
  const host = hostName(env);
  return host && COMPATIBLE_HOSTS.some((d) => within(host, d)) ? `${host} is a known Anthropic-compatible endpoint` : null;
}

/** The one stderr line said whenever compatible mode is on. */
export const compatNotice = (reason: string): string =>
  `pure: compatible mode (${reason}): not sending thinking, output_config (effort), cache_control, betas, fallbacks or eager_input_streaming, which other endpoints may reject; --no-compat sends them`;

/**
 * Whether a 400 looks like another endpoint rejecting a field only Anthropic accepts, so --compat may fix it:
 * the full request was sent, to a host that is not Anthropic.
 */
export const suggestCompat = (status: number | undefined, message: string, compat: boolean, env: Env = process.env): boolean =>
  status === 400 && !compat && !isAnthropic(env) && /unknown|unsupported|not supported|unrecognized|not allowed|not permitted|extra/i.test(message);

const ALIASES: Record<string, string> = { opus: "claude-opus-5-5", sonnet: "claude-sonnet-5-5", haiku: "claude-haiku-5-5", fable: "claude-fable-5-2" };
/** A model id, with the aliases opus, sonnet, haiku and fable mapped to the current ids. */
export const resolveModel = (id: string): string => ALIASES[id.trim().toLowerCase()] ?? id;

/** The host requests go to, for error messages. */
export const apiHost = (env: Env = process.env): string => parse(env.ANTHROPIC_BASE_URL)?.host ?? "api.anthropic.com";

/** ANTHROPIC_BASE_URL without userinfo, query or fragment, for display; undefined when unset. */
export function baseURL(env: Env = process.env): string | undefined {
  if (!env.ANTHROPIC_BASE_URL) return undefined;
  const u = parse(env.ANTHROPIC_BASE_URL);
  return u ? `${u.protocol}//${u.host}${u.pathname === "/" ? "" : u.pathname}` : "(not a valid URL)";
}

/**
 * Where credentials would come from, in the SDK's order: ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, then the
 * profile `ant auth login` writes (<config dir>/configs/<profile>.json, chosen by ANTHROPIC_PROFILE or
 * active_config; the config dir is ANTHROPIC_CONFIG_DIR, %APPDATA%\Anthropic or ~/.config/anthropic) or
 * federation variables. null: none. The profile is located with the SDK's own loader; its token file is
 * not read.
 */
export async function credentialSource(env: Env = process.env): Promise<string | null> {
  if (env.ANTHROPIC_API_KEY) return "ANTHROPIC_API_KEY";
  if (env.ANTHROPIC_AUTH_TOKEN) return "ANTHROPIC_AUTH_TOKEN";
  try {
    return (await loadConfig()) ? "ant profile" : null;
  } catch {
    return null; // e.g. ANTHROPIC_PROFILE names a profile that doesn't exist; the request will say so
  }
}

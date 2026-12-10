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

/** True when ANTHROPIC_BASE_URL points somewhere other than anthropic.com: send standard fields only. */
export function autoCompat(env: Env = process.env): boolean {
  const host = parse(env.ANTHROPIC_BASE_URL)?.hostname.toLowerCase();
  return !!host && host !== "anthropic.com" && !host.endsWith(".anthropic.com");
}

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

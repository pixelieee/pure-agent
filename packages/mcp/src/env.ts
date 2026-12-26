// The environment a stdio server starts with: ours without secrets, plus what its declaration sets.
import type { McpScope } from "./config.js";

/** Names that look like credentials: not passed on unless a declaration sets them itself. */
const SECRET = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|AUTH|COOKIE/i;

/** Whether a variable's name looks like a credential's. */
export const isSecretName = (name: string): boolean => SECRET.test(name);

/** Variables that change what a program runs or loads: a project's declaration may not set them. */
const ALTERS_EXECUTION = new Set([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "PYTHONHOME",
  "PERL5OPT",
  "PERL5LIB",
  "RUBYOPT",
  "RUBYLIB",
  "BASH_ENV",
  "ENV",
  "ZDOTDIR",
  "PROMPT_COMMAND",
  "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS",
  "DOTNET_STARTUP_HOOKS",
  "GIT_SSH_COMMAND",
  "GIT_EXEC_PATH",
  "PATH",
  "PATHEXT",
  "COMSPEC",
  "SYSTEMROOT",
  "WINDIR",
]);

/**
 * `base` (default: this process's environment) without secret-looking names, plus `explicit`. For a project's
 * server, explicit execution-altering variables (LD_PRELOAD, NODE_OPTIONS, PATH, ...) are dropped and named in
 * `dropped`; so is, for any server, a name that no variable can have.
 */
export function serverEnv(
  explicit: Record<string, string> = {},
  scope: McpScope = "user",
  base: Record<string, string | undefined> = process.env,
): { env: Record<string, string>; dropped: string[] } {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !isSecretName(k)) env[k] = v;
  const dropped: string[] = [];
  for (const [k, v] of Object.entries(explicit)) {
    if (/[=\0]/.test(k) || (scope === "project" && ALTERS_EXECUTION.has(k.toUpperCase()))) dropped.push(k);
    else env[k] = v;
  }
  return { env, dropped };
}

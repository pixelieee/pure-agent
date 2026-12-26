// Settings of the right form that name something which is not there: said at the start, not at the first use.
import { findProgram } from "@pure-agent/core";
import { findScheme, SCHEMES } from "@pure-agent/tui";
import type { PureConfig } from "./settings.js";

/** What the settings name and pure cannot find: the shell, the colour scheme. */
export function notThere({ shell, scheme }: PureConfig): string[] {
  const out: string[] = [];
  if (shell && !findProgram(shell)) out.push(`the "shell" setting: there is no ${shell}, so no command can run`);
  if (scheme && !findScheme(scheme)) out.push(`the "scheme" setting: there is no ${scheme} (${SCHEMES.map((s) => s.name).join(", ")})`);
  return out;
}

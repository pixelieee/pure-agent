// /mcp: the MCP servers and their state; approving the project's; reconnecting one.
import { c, safe } from "../common/terminal-text.js";
import { tilde } from "../config/paths.js";
import type { CommandContext, SlashCommand } from "./types.js";

const STATE: Record<string, (s: string) => string> = {
  ready: c.green,
  connecting: c.gray,
  disconnected: c.yellow,
  failed: c.red,
  pending: c.yellow,
  off: c.gray,
  closed: c.gray,
};

function list({ mcp, out }: CommandContext): void {
  if (!mcp.set.defs.length) return out.print(c.gray("no MCP servers · add them to ~/.pure/mcp.json or .mcp.json (Claude Code's format)"));
  const live = new Map(mcp.hub.status().map((s) => [s.name, s]));
  let file = "";
  for (const d of mcp.set.defs) {
    if (d.file !== file) {
      file = d.file;
      out.print(c.gray(tilde(file)));
    }
    const s = live.get(d.name);
    const status = mcp.set.status(d);
    const state = status === "starts" ? (s?.state ?? "off") : status === "pending" ? "pending" : "off";
    const label = state === "pending" ? "not approved" : state === "ready" ? `${s?.tools ?? 0} tool${s?.tools === 1 ? "" : "s"}` : state;
    out.print(`  ${safe(d.name).padEnd(20)} ${(d.config.url ? "http" : "stdio").padEnd(6)} ${(STATE[state] ?? c.gray)(label)}`);
    if (state === "pending" && d.config.cwd) out.print(c.gray(`    runs in ${safe(tilde(d.config.cwd))}`));
    if (s?.error && state !== "ready") out.print(c.gray(`    ${safe(s.error).slice(0, 200)}`));
    if (s?.droppedEnv) out.print(c.gray(`    not set for a project server: ${s.droppedEnv.map(safe).join(", ")}`));
  }
  for (const d of mcp.set.diagnostics) out.print(c.yellow(safe(d)));
  if (mcp.set.defs.some((d) => mcp.set.status(d) === "pending"))
    out.print(
      c.gray(
        "/mcp approve starts the project's servers from now on; editing one's declaration needs approving again, a change to the program it runs does not",
      ),
    );
}

export const mcp: SlashCommand = {
  name: "mcp",
  args: "[approve | reconnect <name>]",
  summary: "list the MCP servers, approve this project's, or reconnect one",
  whileBusy: true,
  async run(ctx, arg) {
    const { mcp: m, out } = ctx;
    const [verb, name] = arg.trim().split(/\s+/);
    if (!verb) return list(ctx);
    if (verb === "approve") {
      const names = m.set.approvePending();
      if (!names.length) return out.note("no project MCP servers wait for approval");
      out.note(`approved ${names.join(", ")}; starting`);
      for (const n of names)
        await m.hub.enable(n).then(
          () => out.note(`${n}: connected`),
          (err: Error) => out.note(`${n}: ${safe(err.message)}`, "warning"),
        );
      return;
    }
    if (verb === "reconnect" && name) {
      if (!m.set.defs.some((d) => d.name === name)) return out.print(c.red(`no MCP server named "${safe(name)}"`));
      return m.hub.reconnect(name).then(
        () => out.note(`${name}: connected`),
        (err: Error) => out.note(`${name}: ${safe(err.message)}`, "warning"),
      );
    }
    out.print(c.red(`unknown argument "${safe(arg)}" · /mcp lists the servers, /mcp approve, /mcp reconnect <name>`));
  },
};

// /mcp: the MCP servers and their state; approving the project's; reconnecting one.
import { c, oneLine, safe } from "../common/terminal-text.js";
import { tilde } from "../config/paths.js";
import { notStarted, reloadMcp, serverRow } from "../modes/extensions.js";
import { approveShown, details } from "./shared.js";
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

/** Every server; of a project's that waits for approval, all that it runs: what is approved is what was shown here. */
function list({ mcp, out }: CommandContext): void {
  if (!mcp.set.defs.length) out.print(c.gray("no MCP servers · add them to ~/.pure/mcp.json or .mcp.json (Claude Code's format)"));
  let file = "";
  const rows = mcp.set.defs.map((d) => serverRow(mcp, d));
  for (const s of rows) {
    if (s.file !== file) {
      file = s.file;
      out.print(c.gray(tilde(file)));
    }
    const n = s.tools.length;
    // Approved by another pure after this one started: off here, until it is connected.
    const elsewhere = s.state === "off" && mcp.set.defs.some((d) => d.name === s.name && mcp.set.status(d) === "starts");
    const label =
      s.state === "pending"
        ? "not approved"
        : s.state === "ready"
          ? `${n} tool${n === 1 ? "" : "s"}`
          : elsewhere
            ? `approved, not started · /mcp reconnect ${s.name}`
            : s.state;
    out.print(`  ${safe(s.name).padEnd(20)} ${s.transport.padEnd(6)} ${(STATE[s.state] ?? c.gray)(label)}`);
    if (s.state === "pending") details(out, { ...s.declaration, host: s.host });
    if (s.error) out.print(c.gray(`    ${oneLine(s.error).slice(0, 200)}`));
    if (s.droppedEnv) details(out, { "not set for a project server": s.droppedEnv.join(", ") });
  }
  mcp.set.shown = rows.flatMap((s) => (s.state === "pending" && s.id) || []);
  for (const d of mcp.set.diagnostics) out.print(c.yellow(oneLine(d)));
  if (rows.some((s) => s.state === "pending"))
    out.print(
      c.gray(
        "/mcp approve starts the project's servers from now on; editing one's declaration needs approving again, a change to the program it runs does not",
      ),
    );
}

export const mcp: SlashCommand = {
  name: "mcp",
  args: "[approve | reconnect <name> | reload]",
  summary: "list the MCP servers, approve this project's, reconnect one, or read their files again",
  whileBusy: true,
  async run(ctx, arg) {
    const { mcp: m, out } = ctx;
    const [verb, name] = arg.trim().split(/\s+/);
    if (!verb) return list(ctx);
    if (verb === "approve") {
      const pending = m.set.defs.filter((d) => m.set.status(d) === "pending");
      if (!pending.length) return out.note("no project MCP servers wait for approval");
      const ids = pending.map((d) => d.hash);
      if (!approveShown(out, m.set, ids, "/mcp", () => list(ctx))) return;
      const names = pending.map((d) => d.name);
      out.note(`approved ${names.join(", ")}; starting`);
      // At once, those that are declared now as they were approved: while one connects, a reload may put another under a name.
      const approved = m.set.defs.filter((d) => ids.includes(d.hash) && m.set.status(d) === "starts");
      await Promise.all(
        approved.map(({ name: n }) =>
          m.hub.enable(n).then(
            () => out.note(`${n}: connected`),
            (err: Error) => out.note(`${n}: ${oneLine(err.message)}`, "warning"),
          ),
        ),
      );
      return;
    }
    if (verb === "reload") {
      await reloadMcp(ctx);
      return list(ctx);
    }
    if (verb === "reconnect" && name) {
      const def = m.set.defs.find((d) => d.name === name);
      if (!def) return out.print(c.red(`no MCP server named "${safe(name)}"`));
      const status = m.set.status(def);
      if (status !== "starts") return out.print(c.red(safe(notStarted(def, status))));
      return m.hub.enable(name).then(
        () => out.note(`${name}: connected`),
        (err: Error) => out.note(`${name}: ${oneLine(err.message)}`, "warning"),
      );
    }
    out.print(c.red(`unknown argument "${safe(arg)}" · /mcp lists the servers, /mcp approve, /mcp reconnect <name>, /mcp reload`));
  },
};

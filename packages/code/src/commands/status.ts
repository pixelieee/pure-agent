import { API_NAMES, apiOf, endpointLabel } from "@pure-agent/ai";
import { baseURL } from "../config/endpoint.js";
import { tokens } from "../config/providers.js";
import { c, safe } from "../common/terminal-text.js";
import { approvals, COMPAT_NOTE, row } from "./shared.js";
import type { SlashCommand } from "./types.js";

const count = (n: number): string => (n < 1000 ? String(n) : tokens(n));
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export const status: SlashCommand = {
  name: "status",
  summary: "model, usage, cache hits and context",
  whileBusy: true,
  run(ctx) {
    const { session, out, compat } = ctx;
    const anthropic = session.providerName === "anthropic";
    const where = anthropic ? (baseURL() ? safe(baseURL()!) : "api.anthropic.com") : endpointLabel(session.providerName, ctx.env, session.providers)!;
    row(out, "model", `${session.label} ${c.gray("·")} ${session.effortUsed}${compat ? c.gray(" (effort not sent)") : ""}`);
    row(out, "via", `${API_NAMES[apiOf(session.providerName, session.providers)]} · ${where} ${c.gray(`· ${session.providerWhy}`)}`);
    if (anthropic && compat) row(out, "request", COMPAT_NOTE);
    if (anthropic && !ctx.credentials) row(out, "credentials", c.yellow("none found"));

    const u = session.stats();
    const id = session.id ? c.gray(` · ${session.id.slice(0, 8)}`) : "";
    row(out, "session", u.tasks ? `${plural(u.tasks, "task")} · ${plural(u.turns, "model turn")}${id}` : c.gray("nothing yet"));
    if (u.turns) {
      row(out, "tokens", `${count(u.input)} in · ${count(u.output)} out`);
      const hit = u.input ? Math.round((100 * u.cacheRead) / u.input) : 0;
      row(out, "cache", `${hit}% hit ${c.gray(`· ${count(u.cacheRead)} of ${count(u.input)} input read from cache`)}`);
      // How full the next request is: the last response's size and what came since; compaction resets it.
      const now = session.agent.contextUsage();
      const used = `${now.estimated ? "~" : ""}${count(now.tokens)}`;
      const share = now.window ? (now.tokens * 100 < now.window ? "<1" : Math.round((100 * now.tokens) / now.window)) : undefined;
      row(
        out,
        "context",
        now.window
          ? `${used} of ${tokens(now.window)} ${c.gray(`· ${share}%${now.threshold !== undefined ? ` · compacts past ${tokens(now.threshold)}` : ""}`)}`
          : used,
      );
    }
    const a = session.side.stats;
    if (a.count) {
      const hit = a.input ? Math.round((100 * a.cacheRead) / a.input) : 0;
      row(out, "btw", `${plural(a.count, "question")} · ${count(a.input)} in · ${count(a.output)} out ${c.gray(`· ${hit}% from cache`)}`);
    }
    const ins = session.agent.log.filter((e) => e.type === "instructions");
    if (ins.length) {
      const used = new Map<string, (typeof ins)[number]["files"][number]>();
      for (const e of ins) {
        if (e.reason !== "change") used.clear(); // the others name every file
        for (const f of e.files) used.set(f.path, f);
        for (const p of e.removed ?? []) used.delete(p);
      }
      const files = [...used.values()].filter((f) => f.kind === undefined);
      const memory = [...used.values()].filter((f) => f.kind === "memory");
      const list = (of: typeof files) => {
        for (const f of of) out.print(`${" ".repeat(12)}${c.gray(safe(f.path))}`);
      };
      const size = (of: typeof files) => count(of.reduce((sum, f) => sum + f.bytes, 0));
      const over = ins.at(-1)!.skipped.filter((s) => s.reason === "budget" || s.reason === "too-large").length;
      row(
        out,
        "AGENTS.md",
        files.length
          ? `${plural(files.length, "file")} ${c.gray(`· ${size(files)} bytes${over ? ` · ${over} over the budget, named only` : ""}`)}`
          : c.gray("none"),
      );
      list(files);
      if (memory.length) {
        const cut = memory.filter((f) => f.truncated).length;
        row(
          out,
          "memory",
          `${plural(memory.length, "file")} ${c.gray(`· ${size(memory)} bytes${cut ? ` · ${cut} over the limit, not given in full` : ""}`)}`,
        );
        list(memory);
      }
    }
    if (ctx.mcp.set.defs.length) {
      const live = ctx.mcp.hub.status();
      const ready = live.filter((s) => s.state === "ready");
      const down = live.filter((s) => s.state === "failed" || s.state === "disconnected").length;
      const pending = ctx.mcp.set.defs.filter((d) => ctx.mcp.set.status(d) === "pending").length;
      const tools = ready.reduce((n, s) => n + s.tools, 0);
      const extra = [down ? c.yellow(`${down} unavailable`) : "", pending ? c.yellow(`${pending} not approved`) : ""].filter(Boolean);
      row(
        out,
        "MCP",
        `${plural(ready.length, "server")} ready ${c.gray(`· ${plural(tools, "tool")}`)}${extra.length ? ` ${c.gray("·")} ${extra.join(c.gray(" · "))}` : ""}`,
      );
    }
    row(out, "approvals", approvals(ctx));
  },
};

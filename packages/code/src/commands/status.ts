import { endpointLabel } from "@pure-agent/ai";
import { baseURL } from "../config/endpoint.js";
import { tokens } from "../config/providers.js";
import { c, safe } from "../modes/render.js";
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
    row(out, "model", `${session.label} ${c.gray("·")} ${session.effort}${compat ? c.gray(" (effort not sent)") : ""}`);
    row(out, "via", `${where} ${c.gray(`· ${session.providerWhy}`)}`);
    if (anthropic && compat) row(out, "request", COMPAT_NOTE);
    if (anthropic && !ctx.credentials) row(out, "credentials", c.yellow("none found"));

    const u = session.stats();
    const id = session.id ? c.gray(` · ${session.id.slice(0, 8)}`) : "";
    row(out, "session", u.tasks ? `${plural(u.tasks, "task")} · ${plural(u.turns, "model turn")}${id}` : c.gray("nothing yet"));
    if (u.turns) {
      row(out, "tokens", `${count(u.input)} in · ${count(u.output)} out`);
      const hit = u.input ? Math.round((100 * u.cacheRead) / u.input) : 0;
      row(out, "cache", `${hit}% hit ${c.gray(`· ${count(u.cacheRead)} of ${count(u.input)} input read from cache`)}`);
      const window = session.modelInfo()?.contextWindow;
      row(
        out,
        "context",
        window
          ? `${count(u.context)} of ${tokens(window)} ${c.gray(`· ${u.context * 100 < window ? "<1" : Math.round((100 * u.context) / window)}%`)}`
          : count(u.context),
      );
    }
    row(out, "approvals", approvals(ctx));
  },
};

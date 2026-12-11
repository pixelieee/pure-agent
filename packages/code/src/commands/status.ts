import { endpointLabel } from "@pure-agent/ai";
import { baseURL } from "../config/endpoint.js";
import { c, safe } from "../modes/render.js";
import { approvals, COMPAT_NOTE, row } from "./shared.js";
import type { SlashCommand } from "./types.js";

export const status: SlashCommand = {
  name: "status",
  summary: "session settings, endpoint and whether credentials are set",
  whileBusy: true,
  run(ctx) {
    const { session, out, compat } = ctx;
    row(out, "provider", `${session.providerName} ${c.gray(`(${session.providerWhy})`)}`);
    row(out, "model", session.model);
    row(out, "effort", session.effort + (compat ? c.gray(" (not sent in compatible mode)") : ""));
    row(out, "cwd", session.agent.executor.cwd);
    row(out, "tools", session.agent.tools.map((t) => t.name).join(", ") || "none");
    row(out, "approvals", approvals(ctx));
    if (session.providerName === "anthropic") {
      if (baseURL()) row(out, "base URL", safe(baseURL()!));
      row(out, "request", compat ? COMPAT_NOTE : "full: thinking, effort and caching");
      row(out, "credentials", ctx.credentials ? "yes" : "no");
    } else row(out, "endpoint", endpointLabel(session.providerName, ctx.env, session.providers)!);
  },
};

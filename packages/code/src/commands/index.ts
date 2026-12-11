// Running slash commands in the plain prompt, and for the TUI the commands it doesn't handle itself.
// What a command prints with console.log is its output.
import os from "node:os";
import path from "node:path";
import { EFFORT_LEVELS, endpointLabel, PROVIDERS, type Effort } from "@pure-agent/ai";
import { age } from "@pure-agent/tui";
import { baseURL } from "../config/endpoint.js";
import { pureHome } from "../config/paths.js";
import { modelLines } from "../config/providers.js";
import { saveUserConfig, userConfigFile } from "../config/settings.js";
import type { ModeContext } from "../modes/context.js";
import { describeError } from "../modes/errors.js";
import { c, safe } from "../modes/render.js";
import { commandHelp } from "./parse.js";

const EFFORTS = EFFORT_LEVELS;

export const COMPAT_NOTE = "compatible mode: no thinking, effort or caching";

/** Which calls run without asking, in words. */
export const approvals = (ctx: ModeContext): string => {
  const auto = [...ctx.allowed].filter((p) => p !== "read");
  return auto.length ? `auto-approving ${auto.join(", ")}` : "writes and commands ask first";
};

/** A path under the home directory as `~/…`. */
export const tilde = (p: string) => (p.startsWith(os.homedir() + path.sep) ? "~" + p.slice(os.homedir().length) : p);

/** A model or effort chosen in the session becomes the default in the user's config file. */
export function remember(patch: { provider?: string; model?: string; effort?: string }): void {
  try {
    saveUserConfig(pureHome(), patch);
  } catch (err) {
    console.log(c.yellow(`cannot save ${userConfigFile(pureHome())}: ${(err as Error).message}`));
  }
}

/** /model <id> or <provider>/<id>: the same conversation, from the next task. False (and said why) when it failed. */
export function switchModel(ctx: ModeContext, arg: string, fresh = false): boolean {
  try {
    ctx.session.switchModel(arg, fresh);
    return true;
  } catch (err) {
    console.log(c.red((err as Error).message));
    return false;
  }
}

/** /model with no id: the models the provider lists, grouped by family, with context window and efforts. */
async function listModels(ctx: ModeContext): Promise<void> {
  const { session } = ctx;
  try {
    const models = await session.agent.provider.listModels?.(AbortSignal.timeout(30_000));
    if (!models?.length) return void console.log(c.gray(`${session.providerName} lists no models; /model <id> switches`));
    for (const line of modelLines(models, session.model)) console.log(/^[ *]/.test(line) ? line : c.bold(line));
    console.log(c.gray(`/model <id> switches; /model <provider>/<id> switches provider too (${PROVIDERS.join(", ")})`));
  } catch (err) {
    console.log(c.red(`cannot list models: ${safe(describeError(ctx, err))}`));
  }
}

/** /resume: list this directory's sessions, or load one into the agent. */
function resume(ctx: ModeContext, arg: string) {
  const { session } = ctx;
  if (ctx.opt.session) return console.log(c.gray("this session is kept in its --session file"));
  const all = session.store.list();
  if (!arg) {
    if (!all.length) return console.log(c.gray("no saved sessions for this directory yet"));
    all.slice(0, 15).forEach((m, i) =>
      console.log(`${String(i + 1).padStart(2)}. ${c.gray(age(m.updated).padEnd(9))} ${safe(m.title) || c.gray("(empty)")} ${c.gray(`· ${m.turns} task${m.turns === 1 ? "" : "s"} · ${safe(m.model)}`)}`),
    );
    return console.log(c.gray("/resume <n> continues one; pure -c continues the latest"));
  }
  const meta = session.store.find(arg);
  if (!meta) return console.log(c.red(`no saved session "${safe(arg)}" (/resume lists them)`));
  try {
    session.resume(meta);
  } catch {
    return console.log(c.red(`session ${meta.id} cannot be read`));
  }
  console.log(c.gray(`resumed: ${safe(meta.title)} · ${meta.turns} task${meta.turns === 1 ? "" : "s"}`));
}

/** Run a slash command. Returns false to quit. */
export async function runCommand(ctx: ModeContext, name: string, arg: string): Promise<boolean> {
  const { session, compat } = ctx;
  const row = (label: string, value: string) => console.log(`${c.gray(label.padEnd(12))}${value}`);
  switch (name) {
    case "exit":
    case "quit":
      return false;
    case "help":
      console.log(`${commandHelp()}\n\n${c.gray("//text sends /text to the model; paths like /src/app.ts go as typed. pure --help lists the options.")}`);
      break;
    case "resume":
      resume(ctx, arg);
      break;
    case "reset":
    case "clear":
      session.reset();
      console.log(c.gray("conversation cleared"));
      break;
    case "model":
      if (/\s/.test(arg)) console.log(c.red("a model id has no spaces"));
      else if (arg) switchModel(ctx, arg) && remember({ provider: session.providerName, model: session.model });
      else await listModels(ctx);
      row("model", session.label + (arg ? c.gray(" (from the next task)") : ""));
      break;
    case "effort":
      if (arg && !EFFORTS.includes(arg as Effort)) console.log(c.red(`effort is one of ${EFFORTS.join(", ")}`));
      else if (arg) {
        // A level the model doesn't take becomes the nearest one it does (the highest below, else the lowest).
        const levels = session.modelInfo()?.efforts;
        const effort = session.setEffort(arg as Effort);
        if (effort !== arg) console.log(c.gray(`${session.model} takes ${levels!.join(", ")}: using ${effort}`));
        remember({ effort });
      }
      row("effort", session.effort + (session.effortOff ? c.gray(" (not sent in compatible mode)") : ""));
      break;
    case "thinking":
      console.log(c.gray(ctx.opt["no-thinking"] ? "thinking is off (--no-thinking)" : "thinking streams here as it happens; --no-thinking turns it off"));
      break;
    case "tools":
      if (!session.agent.tools.length) console.log(c.gray("no tools"));
      for (const t of session.agent.tools) row(t.name, `${c.gray(t.permission.padEnd(6))} ${t.description.split("\n")[0].slice(0, 80)}`);
      break;
    case "status":
      row("provider", `${session.providerName} ${c.gray(`(${session.providerWhy})`)}`);
      row("model", session.model);
      row("effort", session.effort + (compat ? c.gray(" (not sent in compatible mode)") : ""));
      row("cwd", session.agent.executor.cwd);
      row("tools", session.agent.tools.map((t) => t.name).join(", ") || "none");
      row("approvals", approvals(ctx));
      if (session.providerName === "anthropic") {
        if (baseURL()) row("base URL", safe(baseURL()!));
        row("request", compat ? COMPAT_NOTE : "full: thinking, effort and caching");
        row("credentials", ctx.credentials ? "yes" : "no");
      } else row("endpoint", endpointLabel(session.providerName, ctx.env)!);
      break;
  }
  return true;
}

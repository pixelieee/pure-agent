import { age } from "@pure-agent/tui";
import { c, safe } from "../common/terminal-text.js";
import type { SlashCommand } from "./types.js";

export const resume: SlashCommand = {
  name: "resume",
  args: "[n|id]",
  summary: "list this directory's saved sessions, or continue one",
  open: (ui, arg) => !arg && !!ui.pickSession && (ui.pickSession(), true),
  async run({ session, opt, out }, arg) {
    if (opt.session) return out.print(c.gray("this session is kept in its --session file"));
    const all = session.store.list();
    if (!arg) {
      if (!all.length) return out.print(c.gray("no saved sessions for this directory yet"));
      all
        .slice(0, 15)
        .forEach((m, i) =>
          out.print(
            `${String(i + 1).padStart(2)}. ${c.gray(age(m.updated).padEnd(9))} ${safe(m.title) || c.gray("(empty)")} ${c.gray(`· ${m.turns} task${m.turns === 1 ? "" : "s"} · ${safe(m.model)}`)}`,
          ),
        );
      return out.print(c.gray("/resume <n> continues one; pure -c continues the latest"));
    }
    const meta = session.store.find(arg);
    if (!meta) return out.print(c.red(`no saved session "${safe(arg)}" (/resume lists them)`));
    try {
      await session.resume(meta);
    } catch {
      return out.print(c.red(`session ${meta.id} cannot be read`));
    }
    out.print(c.gray(`resumed: ${safe(meta.title)} · ${meta.turns} task${meta.turns === 1 ? "" : "s"}`));
  },
};

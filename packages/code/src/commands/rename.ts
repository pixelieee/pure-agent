import { c, safe } from "../common/terminal-text.js";
import { sessionTitle } from "../session/store.js";
import type { SlashCommand } from "./types.js";

export const rename: SlashCommand = {
  name: "rename",
  args: "<name>",
  summary: "name this session in /resume and the start screen",
  whileBusy: true,
  run({ session, out }, arg) {
    const name = sessionTitle(arg);
    if (!name) return out.print(c.gray("/rename <name> names this session in /resume and the start screen"));
    if (!session.rename(name)) return out.print(c.gray("this session is kept in its --session file, which has no name"));
    out.print(c.gray(`renamed: ${safe(name)}`));
  },
};

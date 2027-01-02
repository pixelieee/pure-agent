// /shells: the commands that run in the background, or ran there in this conversation. `/shells stop <id>` stops one.
import { commandTable } from "../modes/beside.js";
import type { SlashCommand } from "./types.js";

export const shells: SlashCommand = {
  name: "shells",
  args: "[stop <id>]",
  summary: "list the commands that run in the background, or stop one",
  whileBusy: true,
  async run({ out, session }, arg) {
    const list = session.commands?.list() ?? [];
    const words = arg.trim().split(/\s+/).filter(Boolean);
    if (!words.length) {
      if (!list.length) return out.note("no commands in the background");
      return out.print(...commandTable(list), ...(list.some((c) => c.endedAt === undefined) ? ["/shells stop <id>"] : []));
    }
    const [verb, id] = words;
    if (verb !== "stop" || !id || words.length > 2) return out.note("/shells · /shells stop <id>", "warning");
    if (!list.some((c) => c.id === id)) return out.note(`there is no background command ${id}`, "warning");
    if (!(await session.commands!.stopCommand(id))) out.note(`${id} has ended already`);
  },
};

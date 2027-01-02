// /narrate [on|off]: whether the model is reminded to say what it does while it works (session/speech.ts). Saved for later sessions.
import { pureHome } from "../config/paths.js";
import { saveUserConfig } from "../config/settings.js";
import { c, safe } from "../common/terminal-text.js";
import type { SlashCommand } from "./types.js";

export const narrate: SlashCommand = {
  name: "narrate",
  args: "[on | off]",
  summary: "remind the model to say what it does while it works",
  whileBusy: true,
  run({ out, narrate: now }, arg) {
    const word = arg.trim();
    if (word && word !== "on" && word !== "off") {
      out.rejected?.();
      return out.note("/narrate on · /narrate off", "warning");
    }
    if (word) {
      now.on = word === "on";
      try {
        saveUserConfig(pureHome(), { narrate: now.on });
      } catch (err) {
        out.print(c.yellow(`not saved, so for this session only: ${safe((err as Error).message)}`));
      }
    }
    if (now.on && !now.reaches)
      return out.note("on, but not in this session: with the core preset or --tools there are no such reminders", "warning");
    out.note(
      now.on
        ? "on: the model is reminded to say what it does while it works · /narrate off"
        : "off: the model is not reminded to say what it does · /narrate on",
    );
  },
};

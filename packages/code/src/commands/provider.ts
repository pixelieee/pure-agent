import { c } from "../modes/render.js";
import type { SlashCommand } from "./types.js";

export const provider: SlashCommand = {
  name: "provider",
  summary: "set a provider's endpoint and key, or add a provider",
  open: (ui) => !!ui.provider && (ui.provider(), true),
  run: ({ out }) =>
    out.print(
      c.gray(
        "/provider is for the full-screen interface. Here: set ARK_API_KEY, OPENAI_API_KEY and *_BASE_URL, or add providers in ~/.pure/config.json",
      ),
    ),
};

// First run: no key for any provider, or the chosen one can't be used. A short setup in the input's place: a provider already in the settings, the user's
// own endpoint, by the API format it speaks (provider-form.ts takes over), or an official API's key. For a key it either explains which environment
// variable to set (the default) or takes the key now, for this session only or saved to a file the user explicitly
// chose. Keys are never stored otherwise.
import { hints, keyId, Picker, type InputEvent, type Look, type PickerResult, wrap } from "@pure-agent/tui";
import { credentialsFile, KEY_VARS, type SetupProvider } from "../../config/credentials.js";
import { formatItems, formatOf, type ProviderApi, type ProviderChoice, providerItems } from "./provider-form.js";

const NAMES: Record<SetupProvider, string> = { openai: "OpenAI", anthropic: "Anthropic" };

export type SetupResult =
  /** A provider from the settings, or the format of one to add. */
  | { kind: "own"; provider: ProviderChoice | ProviderApi }
  | { kind: "env"; provider: SetupProvider }
  | { kind: "key"; provider: SetupProvider; key: string; save: boolean };

/** The setup, drawn and driven like the other pickers. `done` gets the answer, or null to quit. */
export class Setup {
  private step: "provider" | "method" | "key" = "provider";
  private provider: SetupProvider = "openai";
  private save = false;
  private key = "";
  private picker: Picker<string>;

  constructor(
    private readonly look: Look,
    private readonly home: string,
    private readonly platform: string,
    /** The user's own providers, from their settings. */
    private readonly own: ProviderChoice[],
    /** Why the provider that was chosen can't be used, when one was. */
    private readonly problem: string | undefined,
    private readonly done: (r: SetupResult | null) => void,
  ) {
    this.picker = this.providers();
  }

  /** How private a saved key is on this platform. */
  private get private(): string {
    return this.platform === "win32" ? "in your user profile" : "readable only by you (0600)";
  }

  private providers(): Picker<string> {
    return new Picker(this.look, {
      title: "Welcome to pure",
      note: "choose how to reach a model",
      filter: false,
      items: [
        ...providerItems(this.own),
        ...formatItems(),
        // "=" keeps them apart from providers' names.
        ...(Object.keys(KEY_VARS) as SetupProvider[]).map((p) => ({
          value: `=${p}`,
          label: NAMES[p],
          description: KEY_VARS[p],
          group: "An official API key",
        })),
      ],
      keys: [
        ["↑↓", "select"],
        ["enter", "choose"],
      ],
    });
  }

  private methods(): Picker<string> {
    const name = KEY_VARS[this.provider];
    return new Picker(this.look, {
      title: `How should pure get ${name}?`,
      filter: false,
      items: [
        { value: "env", label: `I'll set ${name} myself`, description: "recommended: pure shows how, then quits" },
        { value: "session", label: "Paste it now, for this session only", description: "nothing is written to disk" },
        { value: "save", label: "Paste it now and save it", description: `to ~/.pure, ${this.private}` },
      ],
      keys: [
        ["↑↓", "select"],
        ["enter", "choose"],
      ],
    });
  }

  handle(e: InputEvent): void {
    if (this.step === "key") return this.keyInput(e);
    const r: PickerResult<string> = this.picker.handle(e);
    if (r?.kind === "cancel") {
      if (this.step === "provider") return this.done(null);
      this.step = "provider";
      this.picker = this.providers();
    } else if (r?.kind === "select" && this.step === "provider") {
      const provider = formatOf(r.value) ?? this.own.find((p) => p.name === r.value);
      if (provider) return this.done({ kind: "own", provider });
      this.provider = r.value.slice(1) as SetupProvider;
      this.step = "method";
      this.picker = this.methods();
    } else if (r?.kind === "select") {
      if (r.value === "env") return this.done({ kind: "env", provider: this.provider });
      this.save = r.value === "save";
      this.step = "key";
    }
  }

  private keyInput(e: InputEvent): void {
    if (e.kind === "paste") this.key += e.text.replace(/\s+/g, "");
    if (e.kind !== "key") return;
    const id = keyId(e);
    if (id === "escape") return void ((this.step = "method"), (this.key = ""));
    if (id === "enter" && this.key) return this.done({ kind: "key", provider: this.provider, key: this.key, save: this.save });
    if (id === "backspace") this.key = this.key.slice(0, -1);
    else if (id === "ctrl+u") this.key = "";
    else if (e.text && !/\s/.test(e.text)) this.key += e.text;
  }

  render(width: number): { lines: string[]; cursor?: { row: number; col: number } } {
    const { theme: t } = this.look;
    if (this.step !== "key") {
      const { lines } = this.picker.render(width);
      const why = this.step === "provider" && this.problem ? wrap(`  ${this.problem}`, width, true).map((l) => t.fg("warning", l)) : [];
      return { lines: [lines[0]!, ...why, ...lines.slice(1)] };
    }
    const dots = "•".repeat(Math.min(this.key.length, Math.max(1, width - 30)));
    const field = `  ${t.fg("muted", "Key:")} ${dots}${this.key ? t.fg("muted", `  ${this.key.length} characters`) : t.fg("muted", "paste it here (hidden)")}`;
    const where = this.save ? `it will be saved to ${credentialsFile(this.home)}, ${this.private}` : "it is kept in memory for this session only";
    return {
      lines: [
        "  " + t.bold(`Paste your ${KEY_VARS[this.provider]}`),
        field,
        "  " + t.fg("muted", where),
        "  " +
          hints(
            [
              ["enter", "continue"],
              ["esc", "back"],
            ],
            this.look,
          ),
      ],
      cursor: { row: 1, col: 7 + dots.length },
    };
  }
}

// First run: no key for any provider. A short setup in the input's place picks the provider, then
// either explains which environment variable to set (the default) or takes the key now, for this
// session only or saved to a file the user explicitly chose. Keys are never stored otherwise.
import fs from "node:fs";
import path from "node:path";
import { hints, keyId, Picker, type InputEvent, type Look, type PickerResult } from "@pure-agent/tui";

export const KEY_VARS = { ark: "ARK_API_KEY", openai: "OPENAI_API_KEY", anthropic: "ANTHROPIC_API_KEY" } as const;
export type SetupProvider = keyof typeof KEY_VARS;
const NAMES: Record<SetupProvider, string> = { ark: "Volcengine Ark", openai: "OpenAI", anthropic: "Anthropic" };

export type SetupResult =
  | { kind: "env"; provider: SetupProvider }
  | { kind: "key"; provider: SetupProvider; key: string; save: boolean };

/** What to do to set the variable on this platform, as lines for the transcript. */
export function envHelp(provider: SetupProvider, platform: string): string[] {
  const name = KEY_VARS[provider];
  const lines =
    platform === "win32"
      ? [`Set ${name} for your account, then open a new terminal:`, `  setx ${name} "<your key>"`]
      : [`Add this to your shell profile (~/.bashrc, ~/.zshrc), then open a new terminal:`, `  export ${name}="<your key>"`];
  if (provider === "ark") lines.push("If you use your own Ark endpoint, set ARK_BASE_URL the same way.");
  return [...lines, "Then run pure again."];
}

/** Saved keys: ~/.pure/credentials.json, only when the user chose it in setup. */
export const credentialsFile = (home: string) => path.join(home, "credentials.json");

/** Put saved keys into `env` where it has none; the environment always wins. */
export function loadCredentials(home: string, env: Record<string, string | undefined>): void {
  let saved: unknown;
  try {
    saved = JSON.parse(fs.readFileSync(credentialsFile(home), "utf8"));
  } catch {
    return;
  }
  for (const name of Object.values(KEY_VARS)) {
    const v = (saved as Record<string, unknown> | null)?.[name];
    if (typeof v === "string" && v && !env[name]) env[name] = v;
  }
}

/** Save one key, readable only by the user (0600; on Windows the file sits in the user's profile). */
export function saveCredential(home: string, name: string, key: string): string {
  const file = credentialsFile(home);
  let saved: Record<string, string> = {};
  try {
    saved = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // A new file.
  }
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ ...saved, [name]: key }, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

/** The setup, drawn and driven like the other pickers. `done` gets the answer, or null to quit. */
export class Setup {
  private step: "provider" | "method" | "key" = "provider";
  private provider: SetupProvider = "ark";
  private save = false;
  private key = "";
  private picker: Picker<string>;

  constructor(
    private readonly look: Look,
    private readonly home: string,
    private readonly platform: string,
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
      title: "Welcome to pure · no API key found",
      note: "step 1 of 2",
      filter: false,
      items: (Object.keys(KEY_VARS) as SetupProvider[]).map((p) => ({ value: p, label: NAMES[p], description: KEY_VARS[p] })),
      keys: [["↑↓", "select"], ["enter", "choose"]],
    });
  }

  private methods(): Picker<string> {
    const name = KEY_VARS[this.provider];
    return new Picker(this.look, {
      title: `How should pure get ${name}?`,
      note: "step 2 of 2",
      filter: false,
      items: [
        { value: "env", label: `I'll set ${name} myself`, description: "recommended: pure shows how, then quits" },
        { value: "session", label: "Paste it now, for this session only", description: "nothing is written to disk" },
        { value: "save", label: "Paste it now and save it", description: `to ~/.pure, ${this.private}` },
      ],
      keys: [["↑↓", "select"], ["enter", "choose"]],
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
      this.provider = r.value as SetupProvider;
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
    if (this.step !== "key") return this.picker.render(width);
    const { theme: t } = this.look;
    const dots = "•".repeat(Math.min(this.key.length, Math.max(1, width - 30)));
    const field = `  ${t.fg("muted", "Key:")} ${dots}${this.key ? t.fg("muted", `  ${this.key.length} characters`) : t.fg("muted", "paste it here (hidden)")}`;
    const where = this.save ? `it will be saved to ${credentialsFile(this.home)}, ${this.private}` : "it is kept in memory for this session only";
    return {
      lines: ["  " + t.bold(`Paste your ${KEY_VARS[this.provider]}`), field, "  " + t.fg("muted", where), "  " + hints([["enter", "continue"], ["esc", "back"]], this.look)],
      cursor: { row: 1, col: 7 + dots.length },
    };
  }
}

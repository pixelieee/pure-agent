// /provider: set a provider's endpoint and key inside a session, or add one by the API format it speaks. A picker
// of providers and formats, then one field at a time in the input's place. The key is typed or pasted hidden and never goes into the
// prompt history, the transcript or the log; where it is kept (memory, or the private credentials file) is
// the user's choice on the last step.
import { API_NAMES } from "@pure-agent/ai";
import { hints, keyId, Picker, type InputEvent, type Look, type PickerResult } from "@pure-agent/tui";

export type ProviderApi = "chat" | "responses" | "anthropic";

/** Rows that add an endpoint, one per API format. A row's value is "+" and the format: no provider's name starts so. */
export const formatItems = () =>
  (
    [
      ["chat", "most hosts: DeepSeek, Kimi, Qwen, vLLM, Ollama"],
      ["responses", "hosts with OpenAI's newer API"],
      ["anthropic", "hosts with Claude's API"],
    ] as const
  ).map(([api, description]) => ({ value: `+${api}`, label: API_NAMES[api], description, group: "Add your own endpoint, by API format" }));
/** The format a `formatItems` row adds; undefined for another row. */
export const formatOf = (value: string) => (value.startsWith("+") ? (value.slice(1) as ProviderApi) : undefined);

/** A provider as the form lists it. Never carries a URL or a key, only whether they are set. */
export interface ProviderChoice {
  name: string;
  api: ProviderApi;
  /** Where a built-in one's requests go: its host, or the variable that sets it. */
  where?: string;
  builtin: boolean;
  keySet: boolean;
  /** Its own endpoint is set (a private gateway, say), rather than the default. */
  ownURL: boolean;
}

/** Rows for the providers there are: the format each speaks, and whether its key is set. */
export const providerItems = (providers: ProviderChoice[]) =>
  providers.map((p) => ({
    value: p.name,
    label: p.name,
    description: [API_NAMES[p.api], p.where, p.keySet ? "key set" : "no key"].filter(Boolean).join(" · "),
    group: "Your providers",
  }));

export interface ProviderSetup {
  name: string;
  builtin: boolean;
  /** For a new provider: the format picked. */
  api?: ProviderApi;
  /** Left out: keep the current one. */
  baseURL?: string;
  /** Left out: keep the current one (or none). */
  key?: string;
  /** For a new provider: its default model. */
  model?: string;
  /** Write the key (and a built-in's URL) to the credentials file, and a new provider to the settings. */
  save: boolean;
}

type Step =
  | { kind: "text"; field: "name" | "baseURL" | "key" | "model"; title: string; hint: string; secret?: boolean; optional?: boolean }
  | { kind: "choice"; field: "save"; title: string; picker: Picker<string> };

const NAME = /^[A-Za-z][\w-]*$/;
const URL = /^https?:\/\/\S+$/;

export class ProviderForm {
  private picker: Picker<string>;
  private steps: Step[] = [];
  private at = -1; // -1: choosing the provider
  private text = "";
  private error = "";
  private readonly got: Partial<ProviderSetup> & { name?: string } = {};

  constructor(
    private readonly look: Look,
    private readonly providers: ProviderChoice[],
    private readonly credentialsFile: string,
    private readonly done: (r: ProviderSetup | null) => void,
    /** Skip the list (the first-run setup showed it): add one of this format, or set up this one. Esc then leaves the form. */
    private readonly start?: ProviderApi | ProviderChoice,
  ) {
    this.picker = new Picker(look, {
      title: "Providers",
      note: "change one, or add your own endpoint",
      filter: false,
      items: [
        ...providerItems(providers),
        ...formatItems(),
      ],
    });
    if (typeof start === "string") this.add(start);
    else if (start) this.change(start);
  }

  private change(choice: ProviderChoice): void {
    Object.assign(this.got, { name: choice.name, builtin: choice.builtin, api: undefined });
    this.steps = this.plan(choice);
    this.go(0);
  }

  private add(api: ProviderApi): void {
    Object.assign(this.got, { name: undefined, builtin: false, api });
    this.steps = this.plan(undefined, api);
    this.go(0);
  }

  private choice(field: "save", title: string, items: { value: string; label: string; description: string }[]): Step {
    return { kind: "choice", field, title, picker: new Picker(this.look, { title, filter: false, items }) };
  }

  private plan(choice: ProviderChoice | undefined, api: ProviderApi = "chat"): Step[] {
    const save = this.choice("save", "Keep it", [
      {
        value: "save",
        label: "Save it",
        description: choice ? `in ${this.credentialsFile}, private to you` : `the provider in config.json, the key in ${this.credentialsFile}`,
      },
      { value: "session", label: "This session only", description: "nothing is written to disk" },
    ]);
    if (choice)
      return [
        {
          kind: "text",
          field: "baseURL",
          title: `${choice.name}: base URL`,
          hint: choice.ownURL ? "enter keeps your current endpoint" : "enter keeps the default endpoint",
          optional: true,
        },
        {
          kind: "text",
          field: "key",
          title: `${choice.name}: API key`,
          hint: choice.keySet ? "enter keeps the current key" : "paste it here",
          secret: true,
          optional: choice.keySet,
        },
        save,
      ];
    return [
      { kind: "text", field: "name", title: `${API_NAMES[api]}: name`, hint: "yours to choose; you pick it with /model <name>/<id> or -P <name>" },
      {
        kind: "text",
        field: "baseURL",
        title: "Base URL",
        hint: api === "anthropic" ? "without /v1, e.g. https://relay.example.com" : "e.g. https://api.example.com/v1",
      },
      { kind: "text", field: "key", title: "API key", hint: "enter for none (a local server)", secret: true, optional: true },
      { kind: "text", field: "model", title: "Default model", hint: "enter to pick one later with /model", optional: true },
      save,
    ];
  }

  handle(e: InputEvent): void {
    if (this.at < 0) {
      const r: PickerResult<string> = this.picker.handle(e);
      if (r?.kind === "cancel") return this.done(null);
      if (r?.kind !== "select") return;
      const api = formatOf(r.value);
      return api ? this.add(api) : this.change(this.providers.find((p) => p.name === r.value)!);
    }
    const step = this.steps[this.at]!;
    if (step.kind === "choice") {
      const r = step.picker.handle(e);
      if (r?.kind === "cancel") return this.go(this.at - 1);
      if (r?.kind === "select") {
        this.got.save = r.value === "save";
        this.go(this.at + 1);
      }
      return;
    }
    if (e.kind === "paste") this.text += step.secret ? e.text.replace(/\s+/g, "") : e.text.replace(/[\r\n]+/g, "").trim();
    if (e.kind !== "key") return;
    const id = keyId(e);
    if (id === "escape") return this.go(this.at - 1);
    if (id === "enter") return this.submit(step);
    if (id === "backspace") this.text = this.text.slice(0, -1);
    else if (id === "ctrl+u") this.text = "";
    else if (e.text && !(step.secret && /\s/.test(e.text))) this.text += e.text;
    this.error = "";
  }

  private submit(step: Extract<Step, { kind: "text" }>): void {
    const v = this.text.trim();
    if (!v && !step.optional) return void (this.error = "this one is needed");
    if (v && step.field === "name" && !NAME.test(v)) return void (this.error = "letters, digits, - and _, starting with a letter");
    if (v && step.field === "name" && ["anthropic", "openai", "openai-compatible"].includes(v))
      return void (this.error = "that name is taken by a built-in provider");
    if (v && step.field === "baseURL" && !URL.test(v)) return void (this.error = "an http:// or https:// URL");
    if (v && step.field === "model" && /\s/.test(v)) return void (this.error = "a model id has no spaces");
    if (v) this.got[step.field] = v;
    else delete this.got[step.field];
    this.go(this.at + 1);
  }

  private go(i: number): void {
    this.text = "";
    this.error = "";
    if (i < 0 && this.start) return this.done(null);
    if (i < 0) return void (this.at = -1);
    if (i >= this.steps.length) return this.done({ save: false, builtin: false, ...this.got, name: this.got.name! } as ProviderSetup);
    this.at = i;
  }

  render(width: number): { lines: string[]; cursor?: { row: number; col: number } } {
    if (this.at < 0) return this.picker.render(width);
    const step = this.steps[this.at]!;
    const progress = `step ${this.at + 1} of ${this.steps.length}`;
    if (step.kind === "choice") return step.picker.render(width);
    const { theme: t } = this.look;
    const shown = step.secret ? "•".repeat(Math.min(this.text.length, Math.max(1, width - 30))) : this.text.slice(-(width - 6));
    const after = step.secret && this.text ? t.fg("muted", `  ${this.text.length} characters`) : "";
    return {
      lines: [
        "  " + t.bold(step.title) + t.fg("muted", `  ${progress}`),
        "  " + t.fg("accent", "❯ ") + shown + after,
        "  " +
          (this.error ? t.fg("warning", this.error) : t.fg("muted", step.hint + (step.secret ? " · hidden, never shown or kept in history" : ""))),
        "  " +
          hints(
            [
              ["enter", "next"],
              ["esc", "back"],
            ],
            this.look,
          ),
      ],
      cursor: { row: 1, col: 4 + shown.length },
    };
  }
}

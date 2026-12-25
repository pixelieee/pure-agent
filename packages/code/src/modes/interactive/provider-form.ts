// /provider: set a provider's endpoint and key inside a session, or add one by the API format it speaks. A picker
// of providers and formats, then one field at a time in the input's place. The key is typed or pasted hidden and never goes into the
// prompt history, the transcript or the log; where it is kept (memory, or the private credentials file) is
// the user's choice on the last step.
import { API_NAMES, PROVIDERS } from "@pure-agent/ai";
import { hints, keyId, modelItems, Picker, safe, type InputEvent, type Look, type ModelChoice, type PickerResult } from "@pure-agent/tui";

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

/** Why a new provider can't be called `name`; undefined when it can. Names that differ only in case count as the same. */
export function nameTaken(name: string, existing: string[]): string | undefined {
  const same = (other: string) => other.toLowerCase() === name.toLowerCase();
  if (PROVIDERS.some(same)) return "that name is taken by a built-in provider";
  const has = existing.find(same);
  return has && `"${has}" exists: pick it in the list to change it, or use another name`;
}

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

/** The models an endpoint lists, or why it lists none. */
export interface ModelList {
  models: ModelChoice[];
  problem?: string;
}

/** What the form needs from the app around it. */
export interface FormHost {
  credentialsFile: string;
  /** Ask a provider being added for its models. Never rejects. */
  models(r: { name: string; api: ProviderApi; baseURL: string; key?: string }, signal: AbortSignal): Promise<ModelList>;
  /** Something changed outside a key press: draw again. */
  redraw(): void;
}

type Step =
  /** The default model, picked from the endpoint's own list; typed only when it gives none. */
  | { kind: "model"; list?: Picker<ModelChoice>; problem?: string; loading?: AbortController }
  | { kind: "text"; field: "name" | "baseURL" | "key" | "model"; title: string; hint: string; secret?: boolean; optional?: boolean }
  | { kind: "choice"; field: "save"; title: string; picker: Picker<string> };

const NAME = /^[A-Za-z][\w-]*$/;
const URL = /^https?:\/\/\S+$/;
const modelIdError = (id: string) => (!id ? "a model id is required" : /\s/.test(id) ? "a model id has no spaces" : "");

export class ProviderForm {
  private picker: Picker<string>;
  private steps: Step[] = [];
  private at = -1; // -1: choosing the provider
  private text = "";
  private error = "";
  private readonly typedModel: Extract<Step, { kind: "text" }> = {
    kind: "text",
    field: "model",
    title: "Default model",
    hint: "type the model's id",
  };
  private readonly got: Partial<ProviderSetup> & { name?: string } = {};

  constructor(
    private readonly look: Look,
    private readonly providers: ProviderChoice[],
    private readonly host: FormHost,
    private readonly done: (r: ProviderSetup | null) => void,
    /** Skip the list (the first-run setup showed it): add one of this format, or set up this one. Esc then leaves the form. */
    private readonly start?: ProviderApi | ProviderChoice,
  ) {
    this.picker = new Picker(look, {
      title: "Providers",
      note: "change one, or add your own endpoint",
      filter: false,
      items: [...providerItems(providers), ...formatItems()],
    });
    if (typeof start === "string") this.add(start);
    else if (start) this.change(start);
  }

  /** Drop what was typed for another provider: one's key must never be filled in, or saved, for the next. */
  private clear(): void {
    delete this.got.baseURL;
    delete this.got.key;
    delete this.got.model;
  }

  private change(choice: ProviderChoice): void {
    this.clear();
    Object.assign(this.got, { name: choice.name, builtin: choice.builtin, api: undefined });
    this.steps = this.plan(choice);
    this.go(0);
  }

  private add(api: ProviderApi): void {
    this.clear();
    Object.assign(this.got, { name: undefined, builtin: false, api });
    this.steps = this.plan(undefined, api);
    this.go(0);
  }

  private choice(field: "save", title: string, items: { value: string; label: string; description: string }[]): Step {
    return { kind: "choice", field, title, picker: new Picker(this.look, { title, filter: false, items, esc: "back" }) };
  }

  private plan(choice: ProviderChoice | undefined, api: ProviderApi = "chat"): Step[] {
    const save = this.choice("save", "Keep it", [
      {
        value: "save",
        label: "Save it",
        description: choice
          ? `in ${this.host.credentialsFile}, private to you`
          : `the provider in config.json, the key in ${this.host.credentialsFile}`,
      },
      { value: "session", label: "This session only", description: "nothing is written to disk" },
    ]);
    const { got } = this;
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
          get hint() {
            if (!choice.keySet) return "paste it here";
            return got.baseURL ? "enter sends the current key to the new URL" : "enter keeps the current key";
          },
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
      { kind: "model" },
      save,
    ];
  }

  /** Ctrl+C closed the form: stop any model list request still in flight. */
  cancel(): void {
    const step = this.steps[this.at];
    if (step?.kind === "model") step.loading?.abort();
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
    if (step.kind === "model") {
      if (step.list) {
        const r = step.list.handle(e);
        if (r?.kind === "cancel") return this.go(this.at - 1);
        if (r?.kind === "handled") this.error = "";
        if (r?.kind === "select") return this.submitModel(r.value.id);
        return;
      }
      if (step.loading) {
        if (e.kind === "key" && keyId(e) === "escape") this.go(this.at - 1);
        return;
      }
      return this.typing(this.typedModel, e);
    }
    this.typing(step, e);
  }

  private typing(step: Extract<Step, { kind: "text" }>, e: InputEvent): void {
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

  private submitModel(id: string): void {
    this.error = modelIdError(id);
    if (this.error) return;
    this.got.model = id;
    this.go(this.at + 1);
  }

  private submit(step: Extract<Step, { kind: "text" }>): void {
    const v = this.text.trim();
    if (!v && !step.optional) return void (this.error = "this one is needed");
    if (step.field === "model") return this.submitModel(v);
    if (v && step.field === "name" && !NAME.test(v)) return void (this.error = "letters, digits, - and _, starting with a letter");
    const names = this.providers.map((p) => p.name);
    const taken = step.field === "name" && nameTaken(v, names);
    if (taken) return void (this.error = taken);
    if (v && step.field === "baseURL" && !URL.test(v)) return void (this.error = "an http:// or https:// URL");
    if (v) this.got[step.field] = v;
    else delete this.got[step.field];
    this.go(this.at + 1);
  }

  /** Ask the new endpoint for its models; the answer makes the step a list, or a field when there is none. */
  private async load(step: Extract<Step, { kind: "model" }>): Promise<void> {
    const loading = new AbortController();
    Object.assign(step, { loading, list: undefined, problem: undefined });
    const { name, api, baseURL, key } = this.got;
    const { models, problem } = await this.host.models({ name: name!, api: api!, baseURL: baseURL!, key }, loading.signal);
    if (step.loading !== loading || loading.signal.aborted) return;
    step.loading = undefined;
    if (models.length)
      step.list = new Picker(this.look, {
        title: "Default model",
        note: `${models.length} models · ${this.progress}`,
        items: modelItems(models, this.got.model),
        esc: "back",
        freeText: (q) => (modelIdError(q) ? null : { value: { id: q, provider: name! }, label: safe(q), description: "use this id" }),
      });
    else step.problem = problem ?? "this endpoint lists no models";
    this.host.redraw();
  }

  private get progress(): string {
    return `step ${this.at + 1} of ${this.steps.length}`;
  }

  private go(i: number): void {
    const left = this.steps[this.at];
    if (left?.kind === "model") left.loading?.abort();
    this.text = "";
    this.error = "";
    if (i < 0 && this.start) return this.done(null);
    if (i < 0) return void (this.at = -1);
    if (i >= this.steps.length) return this.done({ save: false, builtin: false, ...this.got, name: this.got.name! } as ProviderSetup);
    this.at = i;
    const step = this.steps[i]!;
    // Back at an earlier field, what was typed is there to correct.
    if (step.kind === "text") this.text = this.got[step.field] ?? "";
    if (step.kind === "model") {
      this.text = this.got.model ?? "";
      // Back from "Keep it": the endpoint is unchanged. Keep the filter and highlighted row.
      if (left?.kind !== "choice") void this.load(step);
    }
  }

  render(width: number): { lines: string[]; cursor?: { row: number; col: number } } {
    if (this.at < 0) return this.picker.render(width);
    const now = this.steps[this.at]!;
    if (now.kind === "choice") return now.picker.render(width);
    const { theme: t } = this.look;
    if (now.kind === "model" && now.list) {
      const view = now.list.render(width);
      if (this.error) view.lines.push("  " + t.fg("warning", this.error));
      return view;
    }
    if (now.kind === "model" && now.loading)
      return {
        lines: [
          "  " + t.bold("Default model") + t.fg("muted", `  ${this.progress}`),
          "  " + t.fg("muted", `asking ${this.got.name} for its models…`),
          "  " + hints([["esc", "back"]], this.look),
        ],
      };
    const step = now.kind === "model" ? this.typedModel : now;
    const problem = now.kind === "model" ? now.problem : undefined;
    const shown = step.secret ? "•".repeat(Math.min(this.text.length, Math.max(1, width - 30))) : this.text.slice(-(width - 6));
    const after = step.secret && this.text ? t.fg("muted", `  ${this.text.length} characters`) : "";
    return {
      lines: [
        "  " + t.bold(step.title) + t.fg("muted", `  ${this.progress}`),
        ...(problem ? ["  " + t.fg("warning", problem)] : []),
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
      cursor: { row: problem ? 2 : 1, col: 4 + shown.length },
    };
  }
}

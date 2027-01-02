// /view settings and live appearance state: colour scheme, background theme, thinking visibility and tool output.
import {
  createTheme,
  DEFAULT_SCHEME,
  detectColorLevel,
  detectGlyphs,
  findScheme,
  glyphs,
  OptionsPicker,
  pickTheme,
  SCHEMES,
  THINKING_VIEWS,
  type Look,
  type ThinkingView,
} from "@pure-agent/tui";
import { thinkingView } from "../../config/settings.js";

/** The scheme to start with: PURE_SCHEME, then the saved one, else the default. */
export const startScheme = (fromEnv?: string, saved?: string): string => findScheme(fromEnv)?.name ?? findScheme(saved)?.name ?? DEFAULT_SCHEME;

/** What /view sets. */
export interface ViewSettings {
  scheme: string;
  theme: "dark" | "light";
  thinking: ThinkingView;
  toolOutput: "brief" | "full";
}

interface ViewTranscript {
  thinkingView: ThinkingView;
  toolView: "brief" | "full";
}

interface ViewInitOptions {
  theme?: "dark" | "light";
  scheme?: string;
  thinking?: ThinkingView;
  toolOutput?: "brief" | "full";
}

const VIEW_ROWS = {
  scheme: {
    label: "Colours",
    values: SCHEMES.map((x) => x.name),
    labels: Object.fromEntries(SCHEMES.map((x) => [x.name, x.label])),
    notes: { pure: "white and gold", classic: "the palette before schemes" } as Record<string, string>,
  },
  theme: { label: "Background", values: ["dark", "light"], notes: { dark: "a dark terminal", light: "a light terminal" } },
  thinking: {
    label: "Thinking",
    values: [...THINKING_VIEWS],
    notes: { full: "streams in full and stays", brief: "latest lines, then one line", hide: "hidden; ctrl+o shows it" },
  },
  toolOutput: {
    label: "Tool output",
    values: ["full", "brief"],
    notes: { full: "all of it", brief: "first lines; ctrl+o shows all, and folds back" },
  },
};

/** /view arguments: a setting's name (or a short one) and a value. */
const VIEW_NAMES: Record<string, keyof ViewSettings> = {
  thinking: "thinking",
  tools: "toolOutput",
  tool: "toolOutput",
  output: "toolOutput",
  theme: "theme",
  background: "theme",
  colours: "scheme",
  colors: "scheme",
  scheme: "scheme",
};

/** What `/view` takes, for an argument that it does not know. */
export const VIEW_USAGE =
  "/view takes colours <name>, background dark|light, thinking full|brief|hide or tools full|brief; /view alone lists them all";

/** Parse `/view <setting> <value>`; returns undefined when the setting or value is unknown. */
export function parseViewArg(arg: string): { key: keyof ViewSettings; value: ViewSettings[keyof ViewSettings] } | undefined {
  const [name = "", value = ""] = arg.trim().toLowerCase().split(/\s+/);
  const key = Object.hasOwn(VIEW_NAMES, name) ? VIEW_NAMES[name] : undefined;
  const v = key === "thinking" ? thinkingView(value) : value;
  if (!key || !(VIEW_ROWS[key].values as readonly string[]).includes(v ?? "")) return undefined;
  return { key, value: v as ViewSettings[keyof ViewSettings] };
}

/** Owns the shared Look object and /view state, including live picker preview and Esc revert. */
export class ViewState {
  readonly look: Look;
  readonly initialThinking: ThinkingView;
  readonly initialToolOutput: "brief" | "full";
  private readonly colorLevel: ReturnType<typeof detectColorLevel>;
  private themeName: ReturnType<typeof pickTheme>;
  private schemeName: string;
  private savedScheme: string;
  private savedTheme: ViewSettings["theme"];

  constructor(env: Record<string, string | undefined>, platform: string, opts: ViewInitOptions) {
    this.colorLevel = detectColorLevel(env, true);
    this.themeName = pickTheme(env.PURE_THEME as never, env, opts.theme);
    this.savedTheme = this.themeName === "light" ? "light" : "dark";
    this.schemeName = this.savedScheme = startScheme(env.PURE_SCHEME, opts.scheme);
    this.look = {
      theme: createTheme(this.themeName, this.colorLevel, this.schemeName),
      glyphs: glyphs(detectGlyphs(env, platform)),
    };
    this.initialThinking = thinkingView(env.PURE_THINKING) ?? opts.thinking ?? "full";
    this.initialToolOutput = opts.toolOutput ?? "brief";
  }

  /** The current /view settings, combining look state and transcript toggles. */
  current(transcript: ViewTranscript): ViewSettings {
    return {
      scheme: this.schemeName,
      theme: this.themeName === "light" ? "light" : "dark",
      thinking: transcript.thinkingView,
      toolOutput: transcript.toolView,
    };
  }

  /** Build the /view picker with live preview of colours and background; Esc reverts to `now`. */
  picker(
    now: ViewSettings,
    onPreview: () => void,
  ): { picker: OptionsPicker; apply: (v: Record<string, string>) => ViewSettings; revert: () => void } {
    const rows = (Object.keys(VIEW_ROWS) as (keyof ViewSettings)[]).map((key) => ({
      key,
      ...VIEW_ROWS[key],
      values: [...VIEW_ROWS[key].values],
      value: now[key],
    }));
    // Colours and background show at once as you move; Esc puts them back.
    const preview = (v: Record<string, string>) => {
      this.paintLook(v.scheme ?? now.scheme, (v.theme ?? now.theme) as ViewSettings["theme"]);
      onPreview();
    };
    return {
      picker: new OptionsPicker(this.look, "View", rows, preview),
      apply: (v) => ({ ...now, ...(v as Partial<ViewSettings>) }),
      revert: () => {
        this.paintLook(now.scheme, now.theme);
        onPreview();
      },
    };
  }

  /** Apply `next` to the look and transcript; returns what changed and its note, or undefined when unchanged. */
  apply(next: ViewSettings, transcript: ViewTranscript): { changed: Partial<ViewSettings>; note: string } | undefined {
    // The picker may already be showing a preview of both colours and background.
    const was = { ...this.current(transcript), scheme: this.savedScheme, theme: this.savedTheme };
    transcript.thinkingView = next.thinking;
    transcript.toolView = next.toolOutput;
    this.paintLook(next.scheme, next.theme);
    const changed = (Object.keys(next) as (keyof ViewSettings)[]).filter((k) => next[k] !== was[k]);
    this.savedScheme = next.scheme;
    this.savedTheme = next.theme;
    if (!changed.length) return undefined;
    const shown = (k: keyof ViewSettings) => (k === "scheme" ? (findScheme(next.scheme)?.label ?? next.scheme) : next[k]);
    return {
      changed: Object.fromEntries(changed.map((k) => [k, next[k]])),
      note: changed.map((k) => `${VIEW_ROWS[k].label.toLowerCase()}: ${shown(k)}`).join(" · "),
    };
  }

  /** Redraw with this scheme and background: the look is shared, so everything drawn from now on follows. */
  private paintLook(scheme: string, theme: ViewSettings["theme"]): void {
    this.schemeName = scheme;
    this.themeName = theme;
    this.look.theme = createTheme(theme, this.colorLevel, scheme);
  }
}

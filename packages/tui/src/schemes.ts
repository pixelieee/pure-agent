// Colour schemes: the palette's colours redrawn after well-known editor themes, plus pure's own. A scheme
// only changes token colours (and the start card's wordmark); body text and the screen background stay the
// terminal's own, as everywhere in the TUI. A scheme without colours for a light background uses the
// default light palette there.
import type { Token } from "./theme.js";

type Palette = Partial<Record<Token, string>>;

export interface Scheme {
  name: string;
  label: string;
  dark: Palette;
  light?: Palette;
}

/** Derive the background tokens from a few base colours, so each scheme lists only what makes it itself. */
function dark(p: {
  accent: string;
  muted: string;
  rule: string;
  band: string;
  strong?: string;
  ok: string;
  warn: string;
  bad: string;
  keyword: string;
  string: string;
  number: string;
  fn: string;
  type: string;
  plan?: string;
  addBg?: string;
  delBg?: string;
}): Palette {
  return {
    accent: p.accent,
    muted: p.muted,
    rule: p.rule,
    userBg: p.band,
    ...(p.strong ? { strong: p.strong } : {}),
    success: p.ok,
    warning: p.warn,
    error: p.bad,
    diffAdd: p.ok,
    diffDel: p.bad,
    ...(p.addBg ? { diffAddBg: p.addBg } : {}),
    ...(p.delBg ? { diffDelBg: p.delBg } : {}),
    synKeyword: p.keyword,
    synString: p.string,
    synNumber: p.number,
    synComment: p.muted,
    synFunction: p.fn,
    synType: p.type,
    modeAsk: p.muted,
    modeEdits: p.ok,
    modePlan: p.plan ?? p.keyword,
    modeAuto: p.warn,
  };
}

export const SCHEMES: Scheme[] = [
  {
    name: "pure",
    label: "Pure",
    // White, warm greys and one gold: champagne for what you act on, everything else quiet.
    dark: dark({
      accent: "#D4B26A",
      muted: "#8E8A82",
      rule: "#34312C",
      band: "#1B1A18",
      strong: "#F4F1EA",
      ok: "#9CC59A",
      warn: "#E0BE76",
      bad: "#E08A80",
      keyword: "#D4B26A",
      string: "#C4CCA8",
      number: "#E6CFA4",
      fn: "#EDE8DD",
      type: "#CDB891",
      plan: "#C9B8E6",
      addBg: "#18241A",
      delBg: "#2A1917",
    }),
    light: {
      accent: "#8A6418",
      muted: "#6B665D",
      rule: "#DDD8CE",
      userBg: "#F4F1EA",
      strong: "#1A1916",
      synKeyword: "#8A6418",
      synString: "#4F6B2E",
      synNumber: "#8A4B14",
      synComment: "#6B665D",
      synFunction: "#1A1916",
      synType: "#7A5A1C",
    },
  },
  {
    name: "classic",
    label: "Classic",
    // The palette in theme.ts, as it has always been.
    dark: {},
  },
  {
    name: "one-dark",
    label: "One Dark Pro",
    dark: dark({
      accent: "#61AFEF",
      muted: "#8B919C",
      rule: "#3E4451",
      band: "#21252B",
      ok: "#98C379",
      warn: "#E5C07B",
      bad: "#E06C75",
      keyword: "#C678DD",
      string: "#98C379",
      number: "#D19A66",
      fn: "#61AFEF",
      type: "#E5C07B",
    }),
  },
  {
    name: "dracula",
    label: "Dracula",
    dark: dark({
      accent: "#BD93F9",
      muted: "#8A93C4",
      rule: "#44475A",
      band: "#21222C",
      ok: "#50FA7B",
      warn: "#FFB86C",
      bad: "#FF5555",
      keyword: "#FF79C6",
      string: "#F1FA8C",
      number: "#BD93F9",
      fn: "#50FA7B",
      type: "#8BE9FD",
    }),
  },
  {
    name: "tokyo-night",
    label: "Tokyo Night",
    dark: dark({
      accent: "#7AA2F7",
      muted: "#7D84AA",
      rule: "#292E42",
      band: "#1A1B26",
      ok: "#9ECE6A",
      warn: "#E0AF68",
      bad: "#F7768E",
      keyword: "#BB9AF7",
      string: "#9ECE6A",
      number: "#FF9E64",
      fn: "#7AA2F7",
      type: "#2AC3DE",
    }),
  },
  {
    name: "catppuccin",
    label: "Catppuccin Mocha",
    dark: dark({
      accent: "#CBA6F7",
      muted: "#8C90A8",
      rule: "#313244",
      band: "#1E1E2E",
      ok: "#A6E3A1",
      warn: "#F9E2AF",
      bad: "#F38BA8",
      keyword: "#CBA6F7",
      string: "#A6E3A1",
      number: "#FAB387",
      fn: "#89B4FA",
      type: "#F9E2AF",
    }),
    light: {
      accent: "#8839EF",
      muted: "#5C5F77",
      rule: "#CCD0DA",
      userBg: "#EFF1F5",
      synKeyword: "#8839EF",
      synString: "#2E7D1F",
      synNumber: "#B5440A",
      synFunction: "#1E66F5",
      synType: "#B05A00",
    },
  },
  {
    name: "github",
    label: "GitHub",
    dark: dark({
      accent: "#58A6FF",
      muted: "#8B949E",
      rule: "#30363D",
      band: "#161B22",
      ok: "#3FB950",
      warn: "#D29922",
      bad: "#F85149",
      keyword: "#FF7B72",
      string: "#A5D6FF",
      number: "#79C0FF",
      fn: "#D2A8FF",
      type: "#FFA657",
    }),
  },
  {
    name: "nord",
    label: "Nord",
    dark: dark({
      accent: "#88C0D0",
      muted: "#9AA3B5",
      rule: "#3B4252",
      band: "#2E3440",
      ok: "#A3BE8C",
      warn: "#EBCB8B",
      bad: "#D0737C",
      keyword: "#81A1C1",
      string: "#A3BE8C",
      number: "#B48EAD",
      fn: "#88C0D0",
      type: "#8FBCBB",
    }),
  },
  {
    name: "gruvbox",
    label: "Gruvbox",
    dark: dark({
      accent: "#83A598",
      muted: "#A89984",
      rule: "#3C3836",
      band: "#282828",
      ok: "#B8BB26",
      warn: "#FABD2F",
      bad: "#FB4934",
      keyword: "#FB4934",
      string: "#B8BB26",
      number: "#D3869B",
      fn: "#FABD2F",
      type: "#8EC07C",
      plan: "#D3869B",
    }),
  },
  {
    name: "rose-pine",
    label: "Rosé Pine",
    dark: dark({
      accent: "#C4A7E7",
      muted: "#908CAA",
      rule: "#26233A",
      band: "#1F1D2E",
      ok: "#9CCFD8",
      warn: "#F6C177",
      bad: "#EB6F92",
      keyword: "#9CCFD8",
      string: "#F6C177",
      number: "#EBBCBA",
      fn: "#EBBCBA",
      type: "#C4A7E7",
    }),
  },
  {
    name: "monokai",
    label: "Monokai",
    dark: dark({
      accent: "#66D9EF",
      muted: "#959079",
      rule: "#3E3D32",
      band: "#272822",
      ok: "#A6E22E",
      warn: "#FD971F",
      bad: "#FF4F8B",
      keyword: "#FF4F8B",
      string: "#E6DB74",
      number: "#AE81FF",
      fn: "#A6E22E",
      type: "#66D9EF",
      plan: "#AE81FF",
    }),
  },
];

/** What pure starts with; createTheme without a scheme draws the classic palette. */
export const DEFAULT_SCHEME = "pure";
export const findScheme = (name: string | undefined): Scheme | undefined => SCHEMES.find((s) => s.name === name);

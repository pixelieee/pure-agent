// A model's words inside a notice, and a file's notes inside the memory section.

/** Characters that show nothing or have no width of their own: control and other odd ones, and marks on the letter before. */
const ODD = "\\p{C}\\p{M}\\p{Default_Ignorable_Code_Point}";
/** What a reader sees as no more than space. */
const GAP = `[\\s${ODD}]*`;
const HIDDEN = `[${ODD}]*`;
const NAMES = ["notice", "report", "user-message", "memory", "instructions"].map((name) => [...name].join(HIDDEN)).join("|");
/** The `<` of one of these tags. */
const TAG = new RegExp(`<(?=${GAP}(?:/${GAP})?(?:${NAMES})\\b)`, "giu");

/** The text with pure's own tags made harmless: it can't end the notice or section it stands in, nor start one of its own. */
export const quoted = (s: string): string => s.replace(TAG, "&lt;");

/** Characters that show nothing or break a line; JSON writes most control characters as escapes, but not these. */
const UNSEEN = /[\p{C}\p{Zl}\p{Zp}]/gu;
const escaped = (c: string) => c.replace(/[\s\S]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** A name, a command or an error inside a sentence of a notice: one string in quotes, on one line, of at most `max` characters. */
export const quotedString = (s: string, max: number): string =>
  quoted(JSON.stringify(s.length > max ? `${s.slice(0, max)}…` : s).replace(UNSEEN, escaped));

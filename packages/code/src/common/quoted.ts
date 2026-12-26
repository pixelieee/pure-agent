// A model's words inside a notice.

/** Characters that show nothing or have no width of their own: control and other odd ones, and marks on the letter before. */
const ODD = "\\p{C}\\p{M}\\p{Default_Ignorable_Code_Point}";
/** What a reader sees as no more than space. */
const GAP = `[\\s${ODD}]*`;
const HIDDEN = `[${ODD}]*`;
const NAMES = ["notice", "report", "user-message"].map((name) => [...name].join(HIDDEN)).join("|");
/** The `<` of one of these tags. */
const TAG = new RegExp(`<(?=${GAP}(?:/${GAP})?(?:${NAMES})\\b)`, "giu");

/** The text with the tags of notices made harmless: it can't end the notice it stands in, nor start one of its own. */
export const quoted = (s: string): string => s.replace(TAG, "&lt;");

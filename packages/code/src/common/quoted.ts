// A model's words inside a notice.

/** What a reader sees as no more than space: white space, and characters that show nothing. */
const GAP = "[\\s\\p{Default_Ignorable_Code_Point}]*";
const HIDDEN = "\\p{Default_Ignorable_Code_Point}*";
const NAMES = ["notice", "report"].map((name) => [...name].join(HIDDEN)).join("|");
/** The `<` of a notice or report tag. */
const TAG = new RegExp(`<(?=${GAP}(?:/${GAP})?(?:${NAMES})\\b)`, "giu");

/** The text with its notice and report tags made harmless: it can't end the notice it stands in, nor start one of its own. */
export const quoted = (s: string): string => s.replace(TAG, "&lt;");

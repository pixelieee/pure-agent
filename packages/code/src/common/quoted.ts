// A model's words inside a notice.

/** The text with its notice and report tags made harmless: it can't end the notice it stands in, nor start one of its own. */
export const quoted = (s: string): string => s.replace(/<(\/?)(notice|report)\b/gi, "&lt;$1$2");

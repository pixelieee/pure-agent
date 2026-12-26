// A model's words inside a notice.

/** The text with the tags of notices made harmless: it can't end the notice it stands in, nor start one of its own. */
export const quoted = (s: string): string => s.replace(/<(\/?)(notice|report|user-message)\b/gi, "&lt;$1$2");

// Text for the terminal: colours, off when stdout is not one, and control characters made visible.

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: string) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
/** Colours by name; each returns the text as it is when stdout is not a terminal or NO_COLOR is set. */
export const c = {
  bold: paint("1"),
  red: paint("31"),
  green: paint("32"),
  yellow: paint("33"),
  blue: paint("34"),
  magenta: paint("35"),
  cyan: paint("36"),
  gray: paint("90"),
};

/**
 * Text from the model or a tool, made safe for the terminal: control characters other than newline
 * and tab are shown as visible escapes, so output can't move the cursor, retitle the window, write
 * the clipboard (OSC 52) or redraw an approval prompt.
 */
export const safe = (s: string) =>
  // C0/C1 controls, plus invisible format characters that reorder or break lines on screen
  // (bidi overrides and isolates, LRM/RLM, line and paragraph separators), and zero-width or
  // invisible characters that can make one word look like another (cu<ZWSP>rl vs curl).
  s.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2069\ufeff]/g, (ch) => {
    const code = ch.charCodeAt(0);
    if (code < 0x20) return "^" + String.fromCharCode(code + 64);
    if (code === 0x7f) return "^?";
    return code <= 0x9f ? `\\x${code.toString(16)}` : `\\u${code.toString(16).padStart(4, "0")}`;
  });

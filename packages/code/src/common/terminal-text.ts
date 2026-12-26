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

/** `safe` text on one line: a warning may quote a name from a file, which can have line breaks. */
export const oneLine = (s: string) =>
  safe(
    s
      .split(/[\r\n]/)
      .map((line) => line.trim())
      .filter(Boolean)
      .join(" "),
  );

/**
 * Text from the model or a tool, made safe for the terminal: control characters other than newline
 * and tab are shown as visible escapes, so output can't move the cursor, retitle the window, write
 * the clipboard (OSC 52) or redraw an approval prompt.
 */
export const safe = (s: string) =>
  // C0/C1 controls, plus invisible format characters that reorder or break lines on screen
  // (bidi overrides and isolates, LRM/RLM, line and paragraph separators), and characters that show
  // nothing (cu<ZWSP>rl vs curl), all but the variation selectors that emoji and symbols carry.
  s.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029\u2800]|(?![\ufe00-\ufe0f])\p{Default_Ignorable_Code_Point}/gu, (ch) => {
    const code = ch.codePointAt(0)!;
    if (code < 0x20) return "^" + String.fromCharCode(code + 64);
    if (code === 0x7f) return "^?";
    if (code > 0xffff) return `\\u{${code.toString(16)}}`;
    return code <= 0x9f ? `\\x${code.toString(16)}` : `\\u${code.toString(16).padStart(4, "0")}`;
  });

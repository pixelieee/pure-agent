// Cutting text to a length without splitting a character: one outside the BMP (an emoji, a rare Han character) takes
// two UTF-16 units, and half of it is not valid text.

const isHigh = (unit: number) => unit >= 0xd800 && unit <= 0xdbff;
const isLow = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff;

/** The start of `text`, at most `max` UTF-16 units, ending with a whole character. */
export function startOf(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = Math.max(0, Math.floor(max));
  return text.slice(0, end > 0 && isHigh(text.charCodeAt(end - 1)) && isLow(text.charCodeAt(end)) ? end - 1 : end);
}

/** The end of `text`, at most `max` UTF-16 units, starting with a whole character. */
export function endOf(text: string, max: number): string {
  if (text.length <= max) return text;
  const from = text.length - Math.max(0, Math.floor(max));
  return text.slice(from > 0 && isHigh(text.charCodeAt(from - 1)) && isLow(text.charCodeAt(from)) ? from + 1 : from);
}

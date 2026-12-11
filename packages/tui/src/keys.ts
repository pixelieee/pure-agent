// Turns terminal input bytes (already UTF-8 decoded) into key, paste and reply events. Understands
// legacy xterm/VT sequences, xterm modifyOtherKeys, kitty's CSI u, bracketed paste, and the Windows
// console's win32-input-mode records, which are the only way to see Shift+Enter there without
// native code.

export interface Key {
  kind: "key";
  /** `enter tab escape backspace delete insert up down left right home end pageup pagedown space f1…f12`,
   *  or the character itself, lower-cased for letters. */
  name: string;
  /** What the key types, when it types something (no Ctrl or Alt). */
  text?: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}
export type InputEvent = Key | { kind: "paste"; text: string } | { kind: "reply"; data: string };

/** `ctrl+alt+shift+name`, the form bindings are written in. */
export const keyId = (k: Key) => [k.ctrl && "ctrl", k.alt && "alt", k.shift && "shift", k.name].filter(Boolean).join("+");

const ESC = "\x1b";
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const key = (name: string, mods = 0, text?: string): Key => ({
  kind: "key",
  name,
  ...(text !== undefined && !(mods & 6) ? { text } : {}),
  shift: !!(mods & 1),
  alt: !!(mods & 2) || !!(mods & 32),
  ctrl: !!(mods & 4),
});

/** The same key with Alt held: it no longer types text. */
function withAlt({ text: _, ...k }: Key): Key {
  return { ...k, alt: true };
}

const CODES: Record<number, string> = { 9: "tab", 13: "enter", 27: "escape", 32: "space", 127: "backspace" };
/** Key for a code point, as kitty CSI u and modifyOtherKeys report it. */
function fromCode(code: number, mods: number): Key {
  if (CODES[code]) return key(CODES[code], mods, code === 32 ? " " : undefined);
  const ch = String.fromCodePoint(code);
  const lower = ch.toLowerCase();
  return key(lower, mods | (ch !== lower ? 1 : 0), mods & 1 ? ch.toUpperCase() : ch);
}

/** One character outside an escape sequence. On Windows `\b` is plain Backspace (libuv without VT input). */
function fromChar(ch: string, win32: boolean): Key {
  const c = ch.codePointAt(0)!;
  if (ch === "\r") return key("enter");
  if (ch === "\t") return key("tab");
  if (ch === "\x7f") return key("backspace");
  if (ch === "\b") return key("backspace", win32 ? 0 : 4);
  if (c === 0) return key("space", 4);
  if (c < 27) return key(String.fromCharCode(c + 96), 4); // Ctrl+A … Ctrl+Z; \n is Ctrl+J
  if (c < 32) return key("\\]^_"[c - 28], 4);
  return fromCode(c, 0);
}

const TILDE: Record<number, string> = { 1: "home", 2: "insert", 3: "delete", 4: "end", 5: "pageup", 6: "pagedown", 7: "home", 8: "end" };
for (const [i, n] of [11, 12, 13, 14, 15, 17, 18, 19, 20, 21, 23, 24].entries()) TILDE[n] = `f${i + 1}`;
const FINAL: Record<string, string> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end", P: "f1", Q: "f2", R: "f3", S: "f4" };

function fromCsi(params: string, final: string): Key | undefined {
  const p = params.split(";").map((x) => x.split(":").map(Number));
  const mods = (p[1]?.[0] || 1) - 1;
  if (final === "u") return p[1]?.[1] === 3 ? undefined : fromCode(p[0][0], mods); // 3 = key release
  if (final === "~" && p[0][0] === 27) return fromCode(p[2]?.[0], mods); // modifyOtherKeys
  if (final === "~") return TILDE[p[0][0]] ? key(TILDE[p[0][0]], mods) : undefined;
  if (final === "Z") return key("tab", mods | 1);
  return FINAL[final] ? key(FINAL[final], mods) : undefined;
}

// Windows virtual-key codes without a character of their own.
const VK: Record<number, string> = { 33: "5~", 34: "6~", 35: "F", 36: "H", 37: "D", 38: "A", 39: "C", 40: "B", 45: "2~", 46: "3~" };
for (let i = 0; i < 12; i++) VK[112 + i] = i < 4 ? "PQRS"[i] : `${[15, 17, 18, 19, 20, 21, 23, 24][i - 4]}~`;
const MODIFIER_VKS = new Set([16, 17, 18, 20, 91, 92, 93, 144, 145]);

/**
 * One win32-input-mode record (`ESC [ Vk ; Sc ; Uc ; Kd ; Cs ; Rc _`) as the VT or CSI u bytes the
 * parser already understands. Characters pass through as text, so a bracketed paste the console
 * re-encoded as records comes out as the original bytes again.
 */
export function win32Record(vk: number, uc: number, down: number, cs: number, repeat: number): string {
  if (!down || MODIFIER_VKS.has(vk)) return "";
  const shift = cs & 0x10 ? 1 : 0;
  const alt = cs & 0x3 ? 2 : 0;
  const ctrl = cs & 0xc ? 4 : 0;
  const altGr = cs & 0x1 && ctrl; // AltGr arrives as Right Alt + Left Ctrl
  const ch = uc ? String.fromCharCode(uc) : "";
  const m = 1 + shift + alt + ctrl;
  let out = "";
  if (vk === 0 || vk === 231)
    out = ch; // VK_PACKET: IME output, injected text
  else if (uc >= 0x20 && uc !== 0x7f && (!alt || altGr)) out = ch;
  else if (vk === 13)
    out = m === 1 ? "\r" : alt && m === 3 ? "\x1b\r" : `\x1b[13;${m}u`; // Ctrl+Enter stays itself, not Ctrl+J
  else if (vk === 9) out = m === 1 ? "\t" : m === 2 ? "\x1b[Z" : `\x1b[9;${m}u`;
  else if (vk === 27) out = m === 1 ? "\x1b[27u" : `\x1b[27;${m}u`;
  else if (vk === 8) out = m === 1 ? "\x7f" : `\x1b[127;${m}u`;
  else if (vk === 32) out = ctrl ? "\0" : " ";
  else if (VK[vk]) {
    const [n, f] = VK[vk].length > 1 ? [VK[vk].slice(0, -1), VK[vk].slice(-1)] : ["1", VK[vk]];
    out = m > 1 ? `\x1b[${n};${m}${f}` : n === "1" ? (/[PQRS]/.test(f) ? `\x1bO${f}` : `\x1b[${f}`) : `\x1b[${n}${f}`;
  } else if (alt && uc >= 0x20 && !ctrl) out = ESC + ch;
  else out = ch;
  return out.repeat(Math.max(1, repeat));
}
const pasted = (text: string): InputEvent => ({ kind: "paste", text: text.replace(/\r\n?/g, "\n") });
const WIN32 = /\x1b\[(\d+);(\d+);(\d+);([01]);(\d+);(\d+)_/g;

/**
 * How the terminal reports modified keys, as seen in the input so far: win32-input-mode records,
 * kitty's CSI u, xterm's modifyOtherKeys, or (only knowable on Windows, where every key of an enabled
 * win32-input-mode comes as a record) plain legacy bytes, which cannot tell Ctrl+Enter from Enter.
 */
export type KeyProtocol = "win32" | "kitty" | "modifyOtherKeys" | "legacy";

export class KeyDecoder {
  /** Undefined until a key says; see KeyProtocol. */
  protocol: KeyProtocol | undefined;
  private buf = "";
  private paste: string | null = null;
  constructor(private readonly platform: string = process.platform) {}

  /** True while an escape sequence (or a lone Esc) waits for more bytes; call `flush()` after a short timeout. */
  get pending(): boolean {
    return this.buf !== "" && this.paste === null;
  }

  /** True inside a bracketed paste; call `flush()` if its end marker never comes. */
  get inPaste(): boolean {
    return this.paste !== null;
  }

  feed(data: string): InputEvent[] {
    let records = false;
    let s = (this.buf + data).replace(WIN32, (_, vk, _sc, uc, down, cs, rc) => ((records = true), win32Record(+vk, +uc, +down, +cs, +rc)));
    if (records) this.protocol = "win32";
    this.buf = "";
    const out: InputEvent[] = [];
    let i = 0;
    while (i < s.length) {
      if (this.paste !== null) {
        // A win32 record or the end marker cut at the edge of this read waits for the next one.
        let rest = s.slice(i);
        const cut = /\x1b(?:\[[\d;]*)?$/.exec(rest);
        if (cut) (this.buf = cut[0]), (rest = rest.slice(0, cut.index));
        const from = Math.max(0, this.paste.length - PASTE_END.length);
        // A win32 record of LF is Ctrl+Enter (the console sends both the same); inside a paste it is LF.
        this.paste += rest.replace(/\x1b\[13;5u/g, "\n");
        const end = this.paste.indexOf(PASTE_END, from);
        if (end < 0) return out;
        out.push(pasted(this.paste.slice(0, end)));
        (s = this.paste.slice(end + PASTE_END.length) + this.buf), (i = 0), (this.paste = null), (this.buf = "");
        continue;
      }
      const seq = this.sequence(s, i);
      if (seq === null) {
        this.buf = s.slice(i);
        break;
      }
      if (seq.text === PASTE_START) this.paste = "";
      else if (seq.event) out.push(seq.event);
      if (seq.event?.kind === "key" && !this.protocol) {
        if (/^\x1b\[[\d;:]+u$/.test(seq.text)) this.protocol = "kitty";
        else if (/^\x1b\[27;[\d;]+~$/.test(seq.text)) this.protocol = "modifyOtherKeys";
        else if (this.platform === "win32" && !records) this.protocol = "legacy";
      }
      i += seq.text.length;
    }
    return out;
  }

  /**
   * Give up waiting: a lone Esc is the Escape key, an unfinished sequence is Alt + its first
   * character, and a paste whose end marker never came ends with the text received so far.
   */
  flush(): InputEvent[] {
    const b = this.buf;
    if (this.paste !== null) {
      const text = this.paste;
      (this.paste = null), (this.buf = "");
      return [pasted(text)];
    }
    if (!this.pending) return [];
    this.buf = "";
    if (b === ESC) return [key("escape")];
    if (b[0] !== ESC) return [fromChar(b, false)];
    return [withAlt(fromChar(b[1], false)), ...this.feed(b.slice(2))];
  }

  /** The sequence starting at `i`, or null when it is cut off. */
  private sequence(s: string, i: number): { text: string; event?: InputEvent } | null {
    const win32 = this.platform === "win32";
    if (s[i] !== ESC) {
      if (/[\ud800-\udbff]/.test(s[i]) && i + 1 === s.length) return null; // the other half is in the next chunk
      const ch = String.fromCodePoint(s.codePointAt(i)!);
      return { text: ch, event: fromChar(ch, win32) };
    }
    const next = s[i + 1];
    if (next === undefined) return null;
    if (next === "[") {
      const m = /^\x1b\[([0-?]*)[ -/]*([@-~])/.exec(s.slice(i, i + 64));
      if (!m) return /^\x1b\[[0-?]*[ -/]*$/.test(s.slice(i)) ? null : { text: ESC, event: key("escape") };
      const reply = /^[<=>?]/.test(m[1]) || /\$y$/.test(m[0]);
      return { text: m[0], event: reply ? { kind: "reply", data: m[0] } : fromCsi(m[1], m[2]) };
    }
    if (next === "O") {
      if (s.length - i < 3) return null;
      const k = FINAL[s[i + 2]];
      return { text: s.slice(i, i + 3), event: k ? key(k) : undefined };
    }
    if (next === "]" || next === "P" || next === "_") {
      const end = /\x07|\x1b\\/.exec(s.slice(i + 2));
      if (!end) return null;
      const text = s.slice(i, i + 2 + end.index + end[0].length);
      return { text, event: { kind: "reply", data: text } };
    }
    if (next === ESC) return { text: ESC, event: key("escape") };
    const ch = String.fromCodePoint(s.codePointAt(i + 1)!);
    const k = fromChar(ch, win32);
    return { text: ESC + ch, event: withAlt(k) };
  }
}

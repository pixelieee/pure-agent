# @pure-agent/tui

The terminal UI kit behind Pure Code. Raw ANSI, no runtime dependencies. It covers the parts a terminal
agent needs: decoding keys and pastes on every platform, measuring text in cells, colour themes by role, a
differential renderer that keeps finished output in the terminal's scrollback, a multi-line editor, streamed
Markdown, diffs, tool cards, approval prompts, menus and pickers.

It knows nothing about agents or models: it renders data it is handed. Pure Code
([`@pure-agent/code`](../code)) connects it to an agent.

## Install

Not on npm yet. Build the repository (see the [root README](../../README.md#install)), then import
`@pure-agent/tui` from inside the workspace. Node.js 20 or later.

## Example

Render Markdown and a status line with the theme and symbols this terminal supports:

```ts
import { createTheme, detectColorLevel, detectGlyphs, glyphs, markdown, pickTheme, statusLine, stringWidth } from "@pure-agent/tui";

const look = {
  theme: createTheme(pickTheme("auto", process.env), detectColorLevel(process.env, process.stdout.isTTY === true)),
  glyphs: glyphs(detectGlyphs(process.env, process.platform)),
};
const width = Math.min(process.stdout.columns || 80, 72);

for (const line of markdown("## Hello\n\nSome **bold** text, `code`, and 中文 (two cells each).", width, look)) console.log(line);
console.log(statusLine({ mode: "accept-edits", model: "openai/gpt-6.2-astra", effort: "high", context: 12 }, width, look));
console.log(stringWidth("中文")); // 4
```

Three interactive demos ship with the package:

```sh
npm run build
node packages/tui/examples/demo.mjs        # the renderer: spinner, resizing box, CJK, committed lines
node packages/tui/examples/input.mjs       # the editor with the slash menu and @file list
node packages/tui/examples/pickers.mjs     # model, effort and session pickers
```

## API

### Terminal and input

| Export | What it is |
|---|---|
| `Terminal` | Raw mode, keyboard protocols, bracketed paste, resize; restores the terminal on stop, exit, crash and signals. `keyboard` says whether Ctrl+Enter can be told from Enter |
| `KeyDecoder`, `keyId`, `win32Record` | Bytes to key, paste and reply events: legacy VT, xterm `modifyOtherKeys`, kitty CSI u, bracketed paste, Windows win32-input-mode |
| `InputEvent`, `Key`, `KeyProtocol` | The decoded events |
| `PasteBurst` | Paste detection for terminals without bracketed paste |
| `modes(platform)` | The escape sequences that turn the keyboard modes on and off |

### Text and layout

| Export | What it is |
|---|---|
| `stringWidth`, `codePointWidth`, `clusterWidth`, `graphemes`, `truncate`, `stripAnsi` | Width in cells by Unicode data (`UNICODE_VERSION`): CJK and emoji take two, combining marks none |
| `setAmbiguousWide` | Count East Asian ambiguous characters as two cells |
| `wrap`, `fit`, `spread`, `box` | Layout helpers that respect cell widths and ANSI styles |

### Look

| Export | What it is |
|---|---|
| `TOKENS`, `createTheme(name, level)`, `Theme`, `Token` | Colour roles (`accent`, `muted`, `error`, `diffAdd`, mode colours, syntax...) drawn at a colour depth. Components use roles, never raw colours |
| `pickTheme`, `detectColorLevel`, `parseOsc11` | Choose `dark`, `light`, `ansi` or `none`, and the depth, from the environment |
| `contrast`, `contrastReport`, `CONTRAST_RULES`, `nearest256` | Palette checks |
| `glyphs(tier)`, `detectGlyphs` | Unicode or ASCII symbol sets |

### Rendering

| Export | What it is |
|---|---|
| `Screen`, `detectSyncOutput` | The differential renderer: commits finished rows to scrollback once, redraws only the live region, uses synchronized output where the terminal has it |
| `Frames`, `Reveal`, `shimmer`, `FrameLog` | Frame scheduling, smooth reveal of streamed text, the status shimmer, frame timing logs |
| `Transcript` | Agent events to blocks: user band, assistant Markdown, thinking, tool cards, turn footers |
| `markdown`, `MarkdownStream` | Streaming Markdown to styled rows |
| `highlight`, `Highlighter`, `languageOf` | Syntax colouring |
| `diffView`, `diffHunks`, `parseUnified` | Diffs with file line numbers and word-level changes |
| `toolCard`, `userBlock`, `assistantText`, `thinkingBlock`, `errorBlock`, `turnFooter`, `safe`, ... | Individual blocks; `safe` makes control characters visible |
| `statusLine`, `phaseLine`, `hints`, `modeLabel`, `MODES`, `busyKeys`, `shortcuts`, `shortcutsSheet` | The status line, the busy row, key hints and the `?` sheet |

### Input widgets

| Export | What it is |
|---|---|
| `Editor`, `History`, `loadHistory`, `appendHistory` | The multi-line input box: readline keys, history, paste chips, shell mode |
| `Completer`, `repoFiles`, `gitignore` | The slash-command menu and the `@` file list |
| `ApprovalPrompt`, `alwaysOf`, `commandRules`, `rulesAllow` | The approval prompt and its "always" rules |
| `readCommands` | The words of a bash command that surely only reads files, for a check of the paths in it |
| `exact` | Text that the user decides about, with every character in sight |
| `Picker`, `ModelPicker`, `EffortPicker`, `sessionPicker`, `ListState`, `renderList`, `fuzzy` | Pickers and lists with fuzzy filtering |

## Documentation

- [Windows and terminals](../code/docs/windows-and-terminals.md): what is detected and how to override it.
- [Key bindings](../code/docs/keybindings.md): the keys as Pure Code uses them.
- [CHANGELOG.md](CHANGELOG.md).

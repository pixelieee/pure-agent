# Windows and terminals

pure's TUI draws with plain ANSI escape sequences and adapts to what the terminal can do: colour depth,
symbols, keyboard protocol and synchronized output. This page lists what it detects and how to override
it.

## Windows

| Terminal | Support |
|---|---|
| Windows Terminal | Full: 24-bit colour, Unicode symbols, Shift+Enter and Ctrl+Enter, synchronized output |
| Console host (conhost), the classic console window | Works with fallbacks: ASCII symbols, no synchronized output; keys may be legacy (see below) |
| VS Code terminal, ConEmu, others that set `TERM_PROGRAM` or `ConEmuANSI` | Unicode symbols; colour and keys depend on the terminal |

pure tells Windows Terminal from conhost by `WT_SESSION`, which Windows Terminal sets. Use Windows Terminal
if you can.

### Keys

On Windows pure turns on win32-input-mode, which makes the console report every key with its modifiers.
Where it works, Shift+Enter inserts a newline and Ctrl+Enter queues a message while a task runs. Where it does not, pure
falls back to the legacy keys: `\` then Enter for a newline, and no key to queue a message ([`enterWhileRunning`](configuration.md) makes Enter that key). Enter twice, or Esc then Enter
(interrupt and send), works in both. pure binds no Alt+Enter: Windows Terminal uses it for full screen. See [Key bindings](keybindings.md#terminals-that-cannot-tell-keys-apart).

Consoles without bracketed paste send a paste as fast keystrokes. pure treats keys that arrive within 30
ms of each other as one paste, so a pasted newline inserts a line instead of sending the prompt.

### Shell commands

The `shell` tool runs bash, as on Linux and macOS: Git for Windows' bash (`Git\bin\bash.exe` under Program
Files, or under `%LOCALAPPDATA%\Programs` for a per-user install), else a `bash.exe` on PATH such as MSYS2's or
Cygwin's. The WSL launcher (`System32\bash.exe`, or the Microsoft Store's in `WindowsApps`) is skipped: it runs Linux, where the working directory has
another path. With no bash, commands run in Windows PowerShell (`powershell.exe -NoProfile -NonInteractive`),
where a failing native command's exit code is passed through, not flattened to 1. The model is told which
shell it has in its system prompt. Commands run hidden, without a console window.

To choose the shell, set `shell` in `~/.pure/config.json` to a path, or to a name on PATH such as `pwsh`
([settings](configuration.md)).

pure looks programs up on PATH only, in its absolute entries: the shell, git, and the commands of [hooks](hooks.md) and [MCP servers](mcp.md). One
in the project needs its path, such as `./tool`. What a command of the `shell` tool starts in turn is up to that command
and to Windows.

### Keys and paths

- Set a key for your account with `setx OPENAI_API_KEY "<your key>"`, then open a new terminal; for one
  session, `$env:OPENAI_API_KEY = "<your key>"`.
- pure's directory is `%USERPROFILE%\.pure`. A key saved by the first-run setup is in that folder, in your
  user profile; Windows has no 0600 mode.
- Session folders are named from the working directory's path compared without case, so `C:\Proj` and
  `c:\proj` share sessions.

### Input methods (IME)

Chinese, Japanese and Korean input works in the input box. Windows Terminal draws the composition at the
cursor, so pure draws nothing after it: the empty input row stays clear, and hints live on the status
line. Wide characters take two cells, and lines wrap without putting closing punctuation such as `。`
or `）` at the start of a row.

## Colour

pure picks a colour depth from the environment, first match wins:

| Condition | Colour |
|---|---|
| `NO_COLOR` is set (any value) | None |
| `FORCE_COLOR=0`, `1`, `2`, `3` | None, 16, 256, 24-bit |
| Not a terminal, or `TERM=dumb` | None |
| `COLORTERM=truecolor` or `24bit`, or Windows Terminal | 24-bit |
| `TERM` ends in `256color` | 256 |
| Otherwise | 16 |

With no colour, emphasis falls back to bold and dim. In 16 colours, backgrounds (the user band, diff tints,
mode pills) are not painted. `NO_COLOR` also turns off colour in `--plain`, one-task output and the start
screen.

### Themes

| Theme | Use |
|---|---|
| `dark` | Dark backgrounds (default) |
| `light` | Light backgrounds |
| `ansi` | The terminal's own 16-colour palette, whatever the depth |
| `none` | No colour |

The TUI uses `PURE_THEME` (also `auto`), else `theme` from the settings files, else `COLORFGBG`, else
`dark`. It does not query the terminal's background, so in a light terminal that does not set
`COLORFGBG` (Windows Terminal, for example), set `PURE_THEME=light` or `"theme": "light"`.

## Symbols

pure uses Unicode symbols (`❯ ● ⎿ ✓ ∴`, box drawing, a braille spinner) or an ASCII set (`> * x ~`,
`+-|`, a `|/-\` spinner):

| Condition | Symbols |
|---|---|
| Windows with `WT_SESSION`, `TERM_PROGRAM` or `ConEmuANSI` | Unicode |
| Windows otherwise (conhost) | ASCII |
| `TERM=linux` (the Linux virtual console) | ASCII |
| `LC_ALL`, `LC_CTYPE` or `LANG` names a charset other than UTF-8 | ASCII |
| Otherwise | Unicode |

The start-screen art is printable ASCII in every terminal.

## Motion

While a task runs, a spinner turns, streamed text is revealed smoothly, and the status verb shimmers.
`PURE_REDUCED_MOTION=1` (any value but `0`) turns the shimmer off; the spinner stays. The shimmer is also
off while an approval waits and in fewer than 256 colours.

pure redraws only when something changes. In terminals with synchronized output (all but conhost, the
Linux console and `TERM=dumb`) each frame is drawn at once, without flicker.

## Other terminals

| Situation | What happens |
|---|---|
| macOS Terminal, iTerm2 | Works. For Alt keys, set Option to send Meta or Esc+ |
| kitty, WezTerm, foot, Ghostty | Full key support through the kitty keyboard protocol |
| xterm | Full key support through `modifyOtherKeys` |
| tmux, screen, SSH | Works. Richer key protocols may not pass through; pure then uses the legacy keys. tmux takes Ctrl+B for itself: press it twice |
| `TERM=dumb`, or `--plain` | Plain lines, no full-screen input |

If the screen looks wrong after a resize or another program wrote to it, press Ctrl+L to redraw.

## Troubleshooting

| Symptom | Try |
|---|---|
| Boxes or question marks instead of symbols | The font lacks those glyphs: use one that has them, such as Cascadia Mono |
| Colours wrong on a light background | `PURE_THEME=light` |
| Shift+Enter sends | The terminal is legacy: use `\` then Enter |
| No colour at all | Check `NO_COLOR`, `TERM` and `FORCE_COLOR` |
| Drawing is slow or flickers | `PURE_DEBUG_FRAMES=1` writes frame times to `pure-frames.log` in the temp directory; attach it to an issue |

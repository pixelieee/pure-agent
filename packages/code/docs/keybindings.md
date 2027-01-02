# Key bindings

These are the keys of the interactive TUI. Press `?` on an empty input to see the short list in the
session. Key bindings cannot be changed yet.

## Sending and running

| Key | Idle | While a task runs |
|---|---|---|
| Enter | Send | Send it to the running task: the model gets it at the next step, and the task goes on |
| Enter twice | Send | Interrupt and send: the second Enter, on the empty input, stops the task and sends at once what still waits. Commands in the background go on. When the task has the message already, it does nothing |
| Ctrl+Enter | Send | Queue the message: it is sent when the agent has nothing left to do, as the next task or while this one only waits |
| Esc | Twice on a non-empty input: clear it | Stop the task. What you typed stays; Enter then sends it as the next task |
| Ctrl+B | Move the cursor one character left | Move the shell command that the task waits for to the [background](permissions-and-security.md#background-commands): the model goes on, and is told when the command ends. With no such command: move the cursor |
| Ctrl+C | Clear the input; on an empty input, twice within 2 s: quit | Stop the task |
| Ctrl+D | On an empty input: quit | On an empty input: quit |
| Up | On an empty input: the previous prompt | On an empty input: take the last queued message back to edit |

A message for the running task is delivered when the current model step ends, with its tool calls, before the next one starts.
A line that runs a [skill](skills.md), `/skill:<name>`, goes the same way, with the skill's instructions.
A queued message waits for the whole task, but not while the task only waits for background commands or workers: then it goes to the model at once. `"enterWhileRunning": "queue"` in `~/.pure/config.json`
([configuration](configuration.md)) swaps the two: Enter queues, and Ctrl+Enter sends to the task. To stop the task and send something else instead, type it and press Enter twice (or Esc,
then Enter). There is no Alt+Enter key: Windows Terminal uses it for full screen. When the task ends, queued messages, and others it did not take, are sent together
as one new task; a skill among them is a task of its own, in its turn. Then Esc stops one task and the next one starts; Up takes the last
message that still waits back to edit. Quitting sends none of them: pure names each, and Up brings it back next time.

## Modes and settings

| Key | Effect |
|---|---|
| Shift+Tab, Alt+M | Cycle the permission mode: `ask` → `accept-edits` → `plan` → `auto` → `ask` |
| Alt+E | Open the effort picker (not while a task runs) |
| Ctrl+O | Expand: a full-screen view of the session with every folded tool output and thinking block in full. Ctrl+O or Esc collapses it again |
| Ctrl+L | Redraw the screen |
| `?` | On an empty input: show or hide the shortcuts sheet |

## Editing the input

The input box follows readline.

| Key | Effect |
|---|---|
| Shift+Enter | Insert a newline |
| `\` then Enter | Insert a newline (the `\` is removed); works in every terminal |
| Left, Right, Ctrl+B, Ctrl+F | Move one character |
| Alt+B, Alt+F, Ctrl+Left, Ctrl+Right | Move one word |
| Home, End, Ctrl+A, Ctrl+E | Start or end of the line |
| Ctrl+Home, Ctrl+End | Start or end of the input |
| Up, Down, Ctrl+P, Ctrl+N | Move one row; past the first or last row, walk the history |
| Backspace, Ctrl+H | Delete the character before the cursor |
| Delete, Ctrl+D | Delete the character under the cursor |
| Ctrl+W, Alt+Backspace, Ctrl+Backspace | Delete the word before the cursor |
| Alt+D | Delete the word after the cursor |
| Ctrl+K | Delete to the end of the line |
| Ctrl+U | Delete to the start of the line |
| Ctrl+Y | Paste the text deleted last |
| `!` | On an empty input: shell mode. Backspace on an empty shell-mode input leaves it |
| `@` | Open the file list |
| `/` | At the start of the input: open the command menu |

## Menus

The command menu (`/`) and the file list (`@`) open under the input.

| Key | Effect |
|---|---|
| Up, Down, Ctrl+P, Ctrl+N, PgUp, PgDn | Select |
| Tab | Complete the command, or insert the path (a directory then lists its contents) |
| Enter | Run the command, or insert the path |
| Esc | Close the menu; it stays closed until the text changes |

## Pickers

`/model`, `/effort`, `/resume` and Alt+E open a picker in place of the input.

| Key | Effect |
|---|---|
| Typing | Filter the list (model and session pickers) |
| Up, Down | Select |
| Left, Right | Change the effort (effort picker, and the effort row of the model picker) |
| Enter | Choose |
| Esc, Ctrl+C | Close without choosing |

## Approval prompt

A prompt takes keys once the keyboard has rested for half a second, so what you were typing as it came up does not
answer it. Ctrl+C works at once.

The prompt shows the whole command, or the whole change of an edit. Long lines wrap: a row with `↳` goes on from the one above.
A command too long for the window shows its start and its end, and `… 12 lines hidden` between them; a change shows its start,
and `… 12 more lines`. A larger window shows more. The question names the file as a path with `..` comes to it, and a character
that shows nothing is written out, such as `\u3164`.

| Key | Effect |
|---|---|
| `y`, `1` | Yes |
| `a`, `2` | Yes, and always for this kind of call this session |
| `n`, `3` | No: type a reason for the model, then Enter (Esc denies without one) |
| Up, Down, Ctrl+P, Ctrl+N, Tab | Move between the options |
| Enter | Choose the selected option |
| Esc | Deny |
| Ctrl+C | Stop the task |

## Question prompt

| Key | Effect |
|---|---|
| `1`-`4` | Pick that option (where several may be picked: tick it) |
| Space | Tick the option under the cursor, where several may be picked |
| Up, Down, Ctrl+P, Ctrl+N | Move between the options |
| Left, Right, Tab, Shift+Tab | Move between the questions |
| Other text | Type an answer of your own in the last row |
| Enter | Answer this question and go to the next open one; after the last, send them all |
| Esc | Dismiss all the questions |
| Ctrl+C | Stop the task |

## Terminals that cannot tell keys apart

Ctrl+Enter and Shift+Enter send the same bytes as Enter in many terminals. pure asks the terminal for a
richer keyboard protocol when it starts:

| Platform | What pure turns on |
|---|---|
| Windows | win32-input-mode, which reports every key with its modifiers |
| Linux, macOS | The kitty keyboard protocol (disambiguate flag) and xterm `modifyOtherKeys` level 2 |

If the terminal accepts one, every key above works. If it does not (pure sees plain bytes on Windows, or
the terminal answers its query without either protocol elsewhere), the terminal is "legacy":

| Key | In a legacy terminal |
|---|---|
| Shift+Enter | Arrives as Enter: it sends. Type `\` then Enter for a newline; the `?` sheet shows this |
| Ctrl+Enter | Arrives as Enter or as Ctrl+J (ignored): only what Enter does is there. The setting `enterWhileRunning` says which that is |

The status line hints and the `?` sheet leave out keys the terminal cannot send. Windows Terminal, kitty,
WezTerm, foot, Ghostty and recent xterm support a richer protocol. See
[Windows and terminals](windows-and-terminals.md).

Alt combinations need the terminal to send Alt as Esc (on macOS, set Option to act as Meta or Esc+ in your
terminal's settings).

## Plain mode

`pure --plain` uses Node's readline: Enter sends, Tab completes commands, Ctrl+C interrupts a task and
quits at the prompt. The keys above do not apply.

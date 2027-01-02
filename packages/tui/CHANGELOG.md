# Changelog

All notable changes to `@pure-agent/tui` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `Terminal.escDecided()`: resolves once an Esc that has been read has been handed out.
- `readCommands(command)`: the words of a bash command that surely only reads files, else undefined.
- `restyle(line, breakLine)`: breaks a styled line with a function for plain text, such as `wordWrap`.
- The slash menu takes command names with a colon, such as `/skill:deploy`.
- `exact`: text that the user decides about, with every character in sight.
- The `remember` tool has a card of its own.
- `alwaysOf`: what "always" covers for a call that asks, or undefined when only a one-time yes is possible.
- `commandRules`, `rulesAllow`: the "always" rules for shell commands, one for each command of a bash chain, with other
  arguments only for the commands listed in `known-commands.ts`, which the text of the rules marks with `…`. They replace
  `commandPrefix` and `ruleAllows`.
- `ApprovalPrompt` takes `bash`: commands run in bash, so that "always" takes a chain apart. A long list of rules wraps while
  some of the command shows.
- `ApprovalPrompt` takes `from`: who asks, shown beside the question. The cards of calls with a `name` and a `task`, or a
  `to` and a `message`, show the name first.
- `ModelChoice.group`: the heading over a provider's models in the model picker.
- `ModelPickerOptions.provider`: the provider to attach to free-text model ids.
- `PickerOptions.esc`: what the hint row says Esc does.

### Changed

- `repoFiles` lists a repository without its file monitor, and fetches nothing in a partial clone.
- `safe` also writes out the characters that show nothing which it left before, such as `\u3164`, but for variation selectors.
- `repoFiles(root, { git, max })`: takes the path of the git program, and walks the directory without it. `max` was the second
  argument.
- `ApprovalPrompt` shows the whole command, change or input: long lines wrap, with a mark on each row that goes on. What is too
  long for the screen shows its start and, but for a change, its end, and how many lines are hidden. Its rows fit in a
  terminal that draws the characters of a cluster one by one, or has older tables of widths. It names the file that a path
  with `..` comes to, and writes out characters that show nothing.
- `diffView` takes `whole`, to wrap long lines instead of cutting them; `highlight` takes `plainComments`.
- A wrapped row opens again only the styles that are still on: a long line with many colours took much time and memory.
- A number keeps its colour together with the marks that follow it (`1️⃣`), and a diff that changes one emoji into another
  no longer cuts them in two.
- `Transcript.hunksOf(name, input)`, the change that an edit or a write makes, takes the place of `hunks(id)`.
- `ModelPicker` still filters on multiple words but no longer offers them as a free-text model id (#227).
- `editHunks` shows an edit call's several replacements together, numbered by the file's lines; the old flat form
  still shows.

### Fixed

- `Transcript.aside(rows)` prints rows about something beside the task once the answer that is being written, or the thinking that is
  shown in full, is whole; `answered()` prints them before that, for a program that ends.
- A long row under a tool call no longer runs over into the next one where the signs are in ASCII, as in the old Windows console.
- `gitignore` compares a rule with a path in a time that grows with their lengths, however many stars the rule has. `?`
  stands for a whole character, also an emoji. A rule over 1,000 characters is left out, and so are the rules after 20,000 in all.
- `repoFiles` lets keys and output through while it walks a directory, and ends the walk after 10 seconds (`maxMs`).
- The transcript shows a hook's text without its control characters, and wraps long lines of pure's own under their start.

## [0.1.0] - 2026-12-17

### Added

- A running tool card shows the last five lines of its output so far (`tool_output`), muted, with how many came
  before; escape sequences are dropped and a line redrawn with `\r` (a progress bar) shows as it ends.
- The approval prompt shows a hook's reason and, since such a call is asked every time, offers only Yes and No.
- `QuestionPrompt`: up to four questions with options, a typed answer, and multi-select boxes. Tool
  cards show `ask_user` as `Ask <question>` with the answers under it.
- A hook that stops the task is a warning note.
- A compaction is a labelled rule in the transcript; `compaction_paused` is a warning note. The status line
  takes `contextTone` and `contextEstimated` from the app.
- The transcript notes a compaction: when it starts, the token counts before and after, or why it failed.
- The package: cell widths, colour themes by role, and Unicode or ASCII symbols detected per terminal (#25).
- The terminal session and key decoder: raw mode, bracketed paste, kitty and `modifyOtherKeys` keyboards,
  Windows win32-input-mode (#26).
- The differential renderer for inline mode (#27).
- Transcript blocks, tool cards and the status line (#34); agent events mapped to blocks, and the approval
  prompt (#36).
- The input box with history and paste chips (#37).
- The slash-command menu and a shared list component (#39); `@` file mentions with a gitignore-aware file
  list (#41).
- Syntax highlighting and the diff renderer (#40); streamed Markdown for assistant text (#45).
- Pickers: model (with an effort row), effort, and sessions (#44).
- Edits shown with the file's line numbers; shell commands coloured as bash or PowerShell (#46).
- Queue, steer and interrupt-and-send while a task runs (#55); Alt+Enter interrupts and sends, and Tab no
  longer steers (#66).
- Layout details: one gutter grid, a padded user band and reply marker (#56); Markdown headings, lists, code
  labels and boxed tables (#57); muted tool output and a full-width turn footer (#58).
- A contrast check for the palette (#60).
- One frame scheduler and a smooth reveal of streamed text (#59).
- A mode pill on the status line (#61); status verb phases, a live token count and a shimmer (#62).
- Thinking shown while it happens, and a shimmer on running tools (#63).
- The input box steps back while a task runs (#64).

### Changed

- Shift+Enter is the one newline key; Ctrl+J no longer inserts a newline. Terminals that cannot report
  Shift+Enter use `\` then Enter, which the `?` sheet shows there (#73).

### Fixed

- Edit previews include every replacement when `replace_all` is enabled.
- Tabs are expanded, split pastes are carried over, and resizes settle in place (#38).
- Model, context and effort stay on the status line at 80 columns; CJK line breaks follow kinsoku rules (#50).
- One timer while thinking (#65); thinking is revealed smoothly, like text (#67).
- The input hint sits on the bottom rule, clear of an IME's composition (#71).
- Retrying a turn clears uncommitted partial text and thinking from the failed attempt so it is never
  concatenated onto the retried reply (#184).

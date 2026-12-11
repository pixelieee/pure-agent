// Input box demo: the editor in the bottom dock with the slash menu and @file list, submissions committed above it.
//   npm run build && node packages/tui/examples/input.mjs
// PURE_THEME=dark|light|ansi|none picks the palette (default: ask the terminal). Ctrl+C quits.
import {
  Completer,
  createTheme,
  detectColorLevel,
  detectGlyphs,
  detectSyncOutput,
  Editor,
  glyphs,
  hints,
  pickTheme,
  repoFiles,
  Screen,
  spread,
  Terminal,
} from "../dist/index.js";

const term = new Terminal();
let ready = false; // keys that arrive while the background is being asked for are dropped
term.start(
  (e) => onEvent(e),
  () => draw(),
);
const background = await term.queryBackground();
const theme = createTheme(
  pickTheme(process.env.PURE_THEME ?? "auto", process.env, background),
  detectColorLevel(process.env, !!process.stdout.isTTY),
);
const g = glyphs(detectGlyphs(process.env, process.platform));
const screen = new Screen({
  write: (s) => term.write(s),
  columns: () => term.columns,
  rows: () => term.rows,
  sync: detectSyncOutput(process.env, process.platform),
});
const editor = new Editor({ theme, glyphs: g, placeholder: "Ask mode: edits and commands ask first (shift+tab to cycle)" });
// The same shape as the cli's command registry (packages/code/src/commands.ts).
const COMMANDS = [
  { name: "help", description: "list commands and how to send text that starts with /" },
  { name: "model", args: "[id]", description: "show the model, or switch it for the next task" },
  { name: "effort", args: "[level]", description: "show the effort, or set it: low, medium, high, xhigh, max" },
  { name: "mode", args: "[ask|edits|plan]", description: "how much the agent may do without asking" },
  { name: "tools", description: "list the tools the agent can use" },
  { name: "status", description: "session settings, endpoint and whether credentials are set" },
  { name: "new", description: "save this session and start an empty one", aliases: ["clear", "reset"] },
  { name: "resume", args: "[query]", description: "pick an earlier session of this project" },
  { name: "copy", args: "[n]", description: "copy the last reply, or its n-th code block" },
  { name: "exit", description: "quit", aliases: ["quit"] },
];
const menu = new Completer(editor, {
  look: { theme, glyphs: g },
  commands: () => COMMANDS,
  files: () => repoFiles(process.cwd()),
  onUpdate: () => draw(),
});
const hint = (pairs) => hints(pairs, { theme, glyphs: g });

function draw() {
  if (!ready) return;
  const width = term.columns - 1;
  const { lines, cursor } = editor.render(width);
  const left = menu.open
    ? ""
    : editor.escArmed
      ? theme.fg("muted", "esc again to clear")
      : editor.mode === "shell"
        ? hint([
            ["enter", "run"],
            ["backspace", "leave shell mode"],
          ])
        : hint([
            ["enter", "send"],
            ["ctrl+j", "newline"],
            ["@", "files"],
            ["!", "shell"],
            ["esc esc", "clear"],
          ]);
  screen.render([...lines, ...menu.render(width), spread(" " + left, theme.fg("muted", `ask ${g.separator} demo `), width)], cursor);
}

function onEvent(e) {
  if (!ready) return;
  if (e.kind === "key" && e.ctrl && e.name === "c") {
    screen.stop();
    term.stop();
    process.exit(0);
  }
  const r = menu.handle(e);
  if (r?.kind === "submit") {
    const glyph = r.mode === "shell" ? theme.fg("warning", g.shell) : theme.fg("accent", g.prompt);
    const body = r.display.split("\n");
    screen.commit([...body.map((l, i) => (i ? "  " : glyph + " ") + l), theme.fg("muted", `  ${g.result} ${r.text.length} chars sent`), ""]);
  }
  draw();
}

ready = true;
screen.commit([theme.bold("pure input demo"), theme.fg("muted", "type, paste, try ctrl+j, ! and the arrows; ctrl+c quits"), ""]);
draw();

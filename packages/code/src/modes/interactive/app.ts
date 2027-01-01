// The interactive session on the TUI. Finished blocks go once into the terminal's scrollback; the live
// region below them holds what is still moving, then the input between two rules and the status line.
// An approval prompt takes the input's place until it is answered.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveModel } from "@pure-agent/ai";
import { type Content, type ContextUsage, type Envelope, findProgram, type Run } from "@pure-agent/core";
import {
  ALT_SCREEN,
  Pager,
  appendHistory,
  ApprovalPrompt,
  QuestionPrompt,
  type QuestionAnswer,
  Completer,
  createTheme,
  detectColorLevel,
  detectGlyphs,
  detectSyncOutput,
  Editor,
  glyphs,
  History,
  markdown,
  repoFiles,
  EffortPicker,
  EFFORTS,
  FrameLog,
  Frames,
  loadHistory,
  ModelPicker,
  MODES,
  OptionsPicker,
  SCHEMES,
  DEFAULT_SCHEME,
  findScheme,
  THINKING_VIEWS,
  pickTheme,
  Screen,
  sessionPicker,
  phaseLine,
  shimmer,
  shortcutsSheet,
  statusLine,
  type StatusInfo,
  Terminal,
  Transcript,
  truncate,
  stringWidth,
  type ApprovalAnswer,
  type InputEvent,
  type Key,
  type Look,
  type Mode,
  type ModelChoice,
  type PickerResult,
  type SessionChoice,
  type TerminalOptions,
  type ThinkingView,
  wordWrap,
  restyle,
  stripAnsi,
  wrap,
} from "@pure-agent/tui";
import { inputTurn } from "../../common/input-turn.js";
import { namesSkill } from "../../session/skill-prompt.js";
import { settlesSteer } from "../../common/steers.js";
import { findCommand, type CommandOutput, type CommandUI } from "../../commands/index.js";
import { commandHelp, parseLine } from "../../commands/parse.js";
import type { ProviderSetup } from "../../config/configure-provider.js";
import { envHelp } from "../../config/credentials.js";
import { type EnterWhileRunning, thinkingView } from "../../config/settings.js";
import { Approvals } from "../approvals.js";
import { BtwPanel, type SideAnswer } from "./btw-panel.js";
import { busyKeys, intentOf, shortcuts } from "./keymap.js";
import { type FormHost, ProviderForm, type ProviderChoice } from "./provider-form.js";
import { Setup, type SetupResult } from "./setup.js";
import { menuEntries, type MenuSkill } from "./slash-menu.js";
import { WaitingMessages } from "./waiting-messages.js";

export interface Host {
  /** Start a task on the current agent. */
  start(content: Content): Run;
  /** For the status line: `provider/model`, effort, and the model's context window when known. */
  info(): { model: string; effort?: string; preferredEffort?: string; contextWindow?: number; usage?: ContextUsage };
  /** Run a slash command from the registry, printing to `out`. False quits. */
  command(name: string, arg: string, out: CommandOutput): Promise<boolean>;
  describeError(err: unknown): string;
  /** Log events of a conversation just loaded (-c, /resume), to draw once. */
  replay?(): { type: string }[] | undefined;
  /** Saved sessions of this directory for /resume, and the one in use. */
  sessions?(): { list: SessionChoice[]; current?: string };
  /** Models to offer in /model: every provider's with a key, or those of `only`, waiting for its list when none is at hand. */
  models?(only?: string): Promise<ModelChoice[]>;
  /** Effort levels of the current model when known; undefined when effort is not sent. */
  efforts?(): string[] | undefined;
  /** Keep the /view choices that were changed for the next start. */
  saveView?(changed: Partial<ViewSettings>): void;
  /** First run: use the key the user gave; returns lines saying where it went. */
  setup?(r: Extract<SetupResult, { kind: "key" }>): Promise<string[]>;
  /** /provider: the providers to list, where keys are saved, and applying what the form got (lines to print; `pick`: choose a model next). */
  providers?(): { list: ProviderChoice[]; credentialsFile: string };
  configureProvider?(r: ProviderSetup): Promise<{ lines: string[]; pick: boolean }>;
  /** The models a provider being added lists (see FormHost.models). */
  endpointModels?: FormHost["models"];
  /** Switch to a provider that is set up already; `pick`: it has no default model, so one is still to be picked. */
  useProvider?(name: string): Promise<{ lines: string[]; pick: boolean }>;
  /** Switch model (and optional effort) for this session only, without writing config.json. */
  setSessionModel?(spec: string, effort?: string): Promise<string[]>;
  /** /btw: a side question on the conversation so far, never saved; and the last one asked. */
  aside?(question: string, opts: { signal: AbortSignal; onText: (text: string) => void }): Promise<SideAnswer>;
  lastAside?(): { question: string; answer: SideAnswer } | undefined;
  /** /swarm: turn swarm mode on, before a task starts. Throws with a message for the user. */
  startSwarm?(): void;
  /** Whether what follows /swarm steps in with one worker: the command does it, also while a task runs. */
  workerStep?(arg: string): boolean;
  /** The swarm's workers that are busy or wait to start, each with what it does now; and whether the lead has nothing to do but wait for them. */
  swarm?(): { workers: { name: string; doing: string }[]; waiting: boolean } | undefined;
}

/** A picker shown in the input's place. */
interface Overlay {
  handle(e: InputEvent): void;
  /** Ctrl+C closed it. */
  cancel?(): void;
  render(width: number): { lines: string[]; cursor?: { row: number; col: number } };
}

export interface InteractiveOptions {
  mode?: Mode;
  /** Started with --yolo: the yolo mode is in the Shift+Tab cycle. */
  yolo?: boolean;
  /** Called with each mode the session switches to (main turns protected paths off in yolo). */
  onMode?: (mode: Mode) => void;
  theme?: "dark" | "light";
  terminal?: TerminalOptions;
  env?: Record<string, string | undefined>;
  platform?: string;
  /** Prompt history, one JSON string per line. */
  historyFile?: string;
  /** The working directory, for @file mentions. */
  cwd?: string;
  /** The skills now, for the slash menu. */
  skills?: () => readonly MenuSkill[];
  /** The text of a file in the working directory, for edit cards with real line numbers. */
  read?: (path: string) => string | undefined;
  /** The shell commands run in ("bash", "PowerShell"), for colouring them. */
  shell?: string;
  /** It is surely bash (see isBash), so an "always" can take commands apart. */
  bash: boolean;
  /** The check of the commands that plan mode runs, as things are now (see Approvals). */
  onlyReads?: () => ((command: string) => boolean) | undefined;
  /** The start card, drawn live (and again on resize) until the first output commits it. */
  header?: (columns: number, rows: number) => string[];
  /** How thinking shows, from the config (PURE_THINKING wins). */
  thinking?: ThinkingView;
  /** Tool cards: first lines, or all of the output. */
  toolOutput?: "brief" | "full";
  /** What Enter does with a message while a task runs. Default "steer". */
  enterWhileRunning?: EnterWhileRunning;
  /** The colour scheme (PURE_SCHEME wins). */
  scheme?: string;
  /**
   * No provider, or a chosen one that can't be used: run the first-run setup, with the pure directory it may save to.
   * `problem` says why the chosen one can't be used. `official`: offer the official APIs that have their key too; whether Anthropic has credentials.
   */
  firstRun?: { home: string; problem?: string; official?: { anthropic: boolean } };
  /** How long, in ms, the keyboard must rest before a question that just came up takes keys. Default 500. */
  settle?: number;
}

/** The status row's left while the box is idle, in place of `? for shortcuts`: what a non-default mode does. */
const MODE_HINT: Partial<Record<Mode, string>> = {
  "accept-edits": "edits run, commands ask · shift+tab to cycle",
  plan: "read-only, proposes a plan · shift+tab to cycle",
  auto: "edits and commands run unasked · shift+tab to cycle",
  yolo: "everything runs unasked, protected paths too · shift+tab to cycle",
};

/** The scheme to start with: PURE_SCHEME, then the saved one, else the default. */
export const startScheme = (fromEnv?: string, saved?: string): string => findScheme(fromEnv)?.name ?? findScheme(saved)?.name ?? DEFAULT_SCHEME;

/** What /view sets. */
export interface ViewSettings {
  scheme: string;
  theme: "dark" | "light";
  thinking: ThinkingView;
  toolOutput: "brief" | "full";
}
const VIEW_ROWS = {
  scheme: {
    label: "Colours",
    values: SCHEMES.map((x) => x.name),
    labels: Object.fromEntries(SCHEMES.map((x) => [x.name, x.label])),
    notes: { pure: "white and gold", classic: "the palette before schemes" } as Record<string, string>,
  },
  theme: { label: "Background", values: ["dark", "light"], notes: { dark: "a dark terminal", light: "a light terminal" } },
  thinking: {
    label: "Thinking",
    values: [...THINKING_VIEWS],
    notes: { full: "streams in full and stays", brief: "latest lines, then one line", hide: "hidden; ctrl+o shows it" },
  },
  toolOutput: {
    label: "Tool output",
    values: ["full", "brief"],
    notes: { full: "all of it", brief: "first lines; ctrl+o shows all, and folds back" },
  },
};
/** /view arguments: a setting's name (or a short one) and a value. */
const VIEW_NAMES: Record<string, keyof ViewSettings> = {
  thinking: "thinking",
  tools: "toolOutput",
  tool: "toolOutput",
  output: "toolOutput",
  theme: "theme",
  background: "theme",
  colours: "scheme",
  colors: "scheme",
  scheme: "scheme",
};

/**
 * The status line's context share: the part of the window in use, "~" while it is an estimate, yellow from 20,000
 * tokens before the point where the conversation is compacted and red past it.
 */
function contextShare(u: ContextUsage | undefined): Pick<StatusInfo, "context" | "contextTone" | "contextEstimated"> {
  if (!u?.window || !u.tokens) return {};
  const tone = u.threshold === undefined ? undefined : u.tokens >= u.threshold ? "error" : u.tokens >= u.threshold - 20_000 ? "warning" : "muted";
  return { context: (100 * u.tokens) / u.window, ...(tone ? { contextTone: tone } : {}), ...(u.estimated ? { contextEstimated: true } : {}) };
}

export class Interactive {
  private readonly approvals: Approvals;
  /** The modes Shift+Tab goes through: yolo only when pure was started with --yolo. */
  private readonly modes: readonly Mode[];

  get mode(): Mode {
    return this.approvals.mode;
  }
  set mode(m: Mode) {
    this.approvals.mode = m;
  }
  private readonly term: Terminal;
  private readonly screen: Screen;
  private readonly look: Look;
  private readonly colorLevel: ReturnType<typeof detectColorLevel>;
  private themeName: ReturnType<typeof pickTheme>;
  private schemeName: string;
  private savedScheme: string;
  private savedTheme: ViewSettings["theme"];
  private readonly transcript: Transcript;
  private readonly editor: Editor;
  private run: { run: Run; start: number } | null = null;
  /** A command that changes the agent and takes a while (/compact): messages sent meanwhile wait for it. */
  private busy: { name: string; queued: string[] } | null = null;
  /** Approvals and questions waiting for the user, first come first asked. */
  private prompts: (ApprovalPrompt | QuestionPrompt)[] = [];
  /** The question that takes keys, and since when the keyboard has rested or a new one has been in front. */
  private asking: ApprovalPrompt | QuestionPrompt | undefined;
  private restingSince = 0;
  private shown: ApprovalPrompt | QuestionPrompt | undefined;
  private readonly settle: number;
  /** Messages typed while a task runs that it has not taken yet. */
  private readonly waiting = new WaitingMessages();
  /** Ctrl+O's full-screen view of the transcript unfolded, on the alternate screen; null when it is closed. */
  private pager: Pager | null = null;
  private readonly completer: Completer;
  private ended = false;
  private overlay: Overlay | null = null;
  private readonly shell?: string;
  private sheet = false;
  private exitArmed = 0;
  /** Every redraw goes through here: coalesced into frames, and ticking only while something moves. */
  private readonly frames: Frames;
  private readonly frameLog?: FrameLog;
  private written = 0;
  /** PURE_REDUCED_MOTION=1: no shimmer (the spinner stays). */
  private readonly still: boolean;
  private finish: () => void = () => {};
  private readonly historyFile?: string;

  constructor(
    private readonly host: Host,
    opts: InteractiveOptions = { bash: false },
  ) {
    const env = opts.env ?? process.env;
    const platform = opts.platform ?? process.platform;
    this.approvals = new Approvals((answer) => this.run?.run.send(answer), opts.bash, "ask", opts.onMode, opts.onlyReads);
    this.settle = opts.settle ?? 500;
    this.modes = MODES.filter((m) => m !== "yolo" || opts.yolo);
    this.mode = opts.mode ?? "ask";
    this.shell = opts.shell && (/powershell|pwsh/i.test(opts.shell) ? "ps1" : "sh");
    this.term = new Terminal({ env, platform, ...opts.terminal });
    this.colorLevel = detectColorLevel(env, true);
    this.themeName = pickTheme(env.PURE_THEME as never, env, opts.theme);
    this.savedTheme = this.themeName === "light" ? "light" : "dark";
    this.schemeName = this.savedScheme = startScheme(env.PURE_SCHEME, opts.scheme);
    this.look = {
      theme: createTheme(this.themeName, this.colorLevel, this.schemeName),
      glyphs: glyphs(detectGlyphs(env, platform)),
    };
    this.still = !!env.PURE_REDUCED_MOTION && env.PURE_REDUCED_MOTION !== "0";
    const debug = env.PURE_DEBUG_FRAMES;
    if (debug) this.frameLog = new FrameLog(debug === "1" ? join(tmpdir(), "pure-frames.log") : debug);
    this.frames = new Frames({
      draw: () => this.paint(),
      next: () => this.nextFrame(),
      measured: (ms) => this.frameLog?.frame(ms, this.written, this.rowsDrawn, this.revealed),
    });
    this.screen = new Screen({
      write: (s) => ((this.written += s.length), this.term.write(s)),
      columns: () => this.term.columns,
      rows: () => this.term.rows,
      sync: detectSyncOutput(env, platform),
    });
    this.historyFile = opts.historyFile;
    const look = this.look;
    // A getter, so /view's theme reaches the input too.
    this.editor = new Editor({
      get theme() {
        return look.theme;
      },
      glyphs: look.glyphs,
      history: new History(opts.historyFile ? loadHistory(opts.historyFile) : []),
    });
    this.completer = new Completer(this.editor, {
      look: this.look,
      commands: () => menuEntries(opts.skills?.() ?? []),
      files: opts.cwd === undefined ? undefined : () => repoFiles(opts.cwd!, { git: findProgram("git") }),
      onUpdate: () => this.draw(),
    });
    this.header = opts.header ?? null;
    if (opts.firstRun) this.firstRunSetup(opts.firstRun, platform);
    this.transcript = new Transcript({
      look: this.look,
      width: () => this.width,
      commit: (rows) => (this.commitHeader(), this.screen.commit(rows, false), this.draw()),
      render: markdown,
      read: opts.read,
      shell: this.shell,
      smooth: true,
      paint: (s) => (this.shimmering ? shimmer(s, Date.now(), this.look.theme) : s),
    });
    this.transcript.thinkingView = thinkingView(env.PURE_THINKING) ?? opts.thinking ?? "full";
    this.transcript.toolView = opts.toolOutput ?? "brief";
    this.enter = opts.enterWhileRunning ?? "steer";
  }

  /** The start card while it is live; null once it is in the scrollback. */
  private header: ((columns: number, rows: number) => string[]) | null = null;

  /** Put the start card in the scrollback, at the window's size now: before the first output, or on exit. */
  private commitHeader(): void {
    if (!this.header) return;
    const rows = this.header(this.term.columns, this.term.rows);
    this.header = null;
    this.screen.commit(rows, false);
  }

  private get width(): number {
    return Math.max(10, this.term.columns - 1);
  }

  /** The approval gate, for the agent's canUseTool (see Approvals). "ask" raises an approval_request, which the prompt answers. */
  gate(...of: Parameters<Approvals["gate"]>): ReturnType<Approvals["gate"]> {
    return this.approvals.gate(...of);
  }

  /** Lines from outside a command (a swarm worker ended, the swarm's table): muted, in the transcript. */
  inform(lines: string[]): void {
    this.transcript.print(lines.flatMap((l) => l.split("\n").flatMap((row) => this.commandRows(row))));
    this.draw();
  }

  /** Something the user should know that no command printed (a save that went elsewhere): a warning note. */
  notice(text: string): void {
    this.note(text, "warning");
  }

  /** Resolves once the keys pressed during a piece of blocking work have been handled. */
  async inputRead(): Promise<void> {
    await inputTurn();
    await this.term.escDecided();
  }

  /** Run until the user exits. */
  start(): Promise<void> {
    return new Promise((resolve) => {
      this.finish = resolve;
      this.term.start(
        (e) => this.input(e),
        () => this.draw(),
      );
      this.term.queryKeyboard();
      this.replay();
      this.frames.flush();
    });
  }

  /** Leave the session: interrupt a running task, restore the terminal. */
  exit(): void {
    if (this.ended) return;
    if (this.pager) this.closePager();
    this.transcript.print(this.waiting.unsent(this.busy?.queued ?? [], !!this.historyFile, this.width, this.look));
    this.ended = true;
    this.frames.stop();
    this.frameLog?.close();
    this.run?.run.send({ type: "interrupt" });
    this.commitHeader();
    this.screen.render([]);
    this.screen.stop();
    this.term.stop();
    this.finish();
  }

  // ---------- tasks ----------

  private submit(text: string): void {
    if (this.historyFile) appendHistory(this.historyFile, text);
    const parsed = parseLine(text);
    if (parsed.kind === "prompt") return this.startTask(parsed.text);
    if (parsed.kind === "unknown") {
      const hint = parsed.suggestion ? `did you mean /${parsed.suggestion}?` : "/help lists the commands";
      return this.note(`unknown command ${parsed.word} · ${hint} · //${parsed.word.slice(1)} sends it as text`, "warning");
    }
    void this.command(parsed.name, parsed.arg);
  }

  /** `queued`: it is marked as one that waited. */
  private startTask(text: string, queued = false): void {
    if (this.busy) {
      this.busy.queued.push(text);
      return this.note(`queued · it goes once /${this.busy.name} is done`);
    }
    let run: Run;
    try {
      run = this.host.start(this.approvals.task(text));
    } catch (err) {
      return this.transcript.error(this.host.describeError(err));
    }
    this.run = { run, start: Date.now() };
    this.transcript.queuedNext = queued;
    this.frameLog?.mark("submit");
    this.firstEvent = this.firstText = false;
    void this.consume(run);
    this.draw();
  }

  private async consume(run: Run): Promise<void> {
    try {
      for await (const env of run) this.event(env);
      await run.result;
    } catch (err) {
      this.transcript.error(this.host.describeError(err));
    } finally {
      this.run = null;
      this.prompts = [];
      this.approvals.clear();
      this.startWaiting(); // also what was sent and the run did not take
    }
  }

  /** What waits becomes the next task (see WaitingMessages.drain). When it can't start, what is behind it does. */
  private startWaiting(): void {
    for (let next: ReturnType<WaitingMessages["drain"]>; !this.run && !this.busy && !this.ended && (next = this.waiting.drain()); )
      this.startTask(next.text, next.queued);
    this.draw();
  }

  /** What Enter does while a task runs. */
  private readonly enter: EnterWhileRunning;
  private firstEvent = false;
  private firstText = false;

  private event(env: Envelope): void {
    this.transcript.push(env);
    const e = env.event;
    if (this.frameLog && !this.firstEvent && e.type !== "user") (this.firstEvent = true), this.frameLog.mark(`first-event ${e.type}`);
    if (settlesSteer(env)) this.waiting.taken();
    if (e.type === "approval_request") {
      const shown = this.approvals.shown(e);
      // Asked just before a switch to another mode: decided like the calls after it.
      if (this.approvals.ask(e))
        this.prompts.push(
          new ApprovalPrompt(shown, this.look, {
            hunks: this.transcript.hunksOf(e.name, e.input),
            shell: this.shell,
            bash: this.approvals.bash,
            ...(env.agent.includes("/") ? { from: env.agent.slice(env.agent.indexOf("/") + 1) } : {}),
          }),
        );
    }
    // Settled without the user: a sub-agent or worker that asked was stopped.
    if (e.type === "approval") {
      this.approvals.drop(e.id);
      this.prompts = this.prompts.filter((p) => p.request.id !== e.id);
    }
    // Questions are asked in plan mode too: answering one changes nothing on disk.
    if (e.type === "question_request") this.prompts.push(new QuestionPrompt(e, this.look));
    this.draw();
  }

  private reply(p: QuestionPrompt, a: QuestionAnswer): void {
    this.prompts.shift();
    this.run?.run.send({ type: "answer", id: p.request.id, ...("answers" in a ? { answers: a.answers } : {}) });
  }

  private answer(p: ApprovalPrompt, a: ApprovalAnswer): void {
    this.approvals.answer(p.request.id, a);
    // "always" may have answered others that waited too.
    this.prompts = this.prompts.filter((q) => q instanceof QuestionPrompt || this.approvals.waits(q.request.id));
  }

  /** See Approvals.forgetTools; the event of each refusal takes its prompt away. */
  forgetTools(prefix: string): void {
    this.approvals.forgetTools(prefix);
  }

  private interrupt(): void {
    this.run?.run.send({ type: "interrupt" });
  }

  // ---------- commands ----------

  /** What the TUI does in a command's place (see SlashCommand.open): pickers, the help sheet, the thinking toggle. */
  private readonly ui: CommandUI = {
    help: () =>
      this.transcript.print([...commandHelp().split("\n"), "", ...shortcutsSheet(this.width, this.look, shortcuts(this.legacyKeys, this.enter))]),
    pickSession: () => {
      const { list, current } = this.host.sessions!();
      if (!list.length) return this.note("no saved sessions for this directory yet");
      this.pick(sessionPicker(this.look, list, { current, rows: Math.max(3, Math.min(10, this.term.rows - 12)) }), (id) =>
        this.command("resume", id),
      );
    },
    pickModel: () => void this.modelPicker(),
    pickEffort: () => this.effortPicker(),
    view: (arg) => this.view(arg),
    provider: () => this.providerForm(),
    btw: (arg) => this.btw(arg),
    swarm: (task) => this.swarm(task),
  };

  /** /swarm <task>: the task goes to the agent as typed, with swarm mode on. */
  private swarm(task: string): boolean {
    if (!this.host.startSwarm || this.host.workerStep?.(task)) return false;
    if (this.run || this.busy) {
      this.note("/swarm waits for the task to finish (esc interrupts it)", "warning");
      return true;
    }
    try {
      this.host.startSwarm();
    } catch (err) {
      this.note((err as Error).message, "warning");
      return true;
    }
    this.startTask(task);
    return true;
  }

  /** /btw: the answer in a panel in the input's place, not in the transcript. False: let the command print. */
  private btw(arg: string): boolean {
    const { aside, lastAside } = this.host;
    if (!aside) return false;
    const question = arg.trim();
    const last = question ? undefined : lastAside?.();
    if (!question && !last) return false;
    const panel: BtwPanel = new BtwPanel(
      this.look,
      question || last!.question,
      () => Math.max(4, Math.floor(this.term.rows / 2)),
      () => this.draw(),
      () => {
        if (this.overlay === panel) this.overlay = null;
        this.draw();
      },
    );
    this.overlay = question ? panel.ask(aside) : panel.show(last!.answer);
    return true;
  }

  /** The pickers this host can back. */
  private get commandUI(): CommandUI {
    const { sessions, models, configureProvider } = this.host;
    return {
      ...this.ui,
      pickSession: sessions && this.ui.pickSession,
      pickModel: models && this.ui.pickModel,
      provider: configureProvider && this.ui.provider,
    };
  }

  /** True when the command ran without throwing or reporting a rejection. The host's boolean only controls exit. */
  private async command(name: string, arg: string): Promise<boolean> {
    const command = findCommand(name);
    if (!command) return false;
    if (this.run && !command.whileBusy) {
      this.note(`/${name} waits for the task to finish (esc interrupts it)`, "warning");
      return false;
    }
    if (this.busy && !command.whileBusy) {
      this.note(`/${name} waits for /${this.busy.name} to finish`, "warning");
      return false;
    }
    if (command.open?.(this.commandUI, arg)) {
      this.draw();
      return false;
    }
    const busy = command.whileBusy ? null : (this.busy = { name, queued: [] });
    // Printed lines go to the transcript indented, together once the command is done; notes go at once.
    const lines: string[] = [];
    let rejected = false;
    const out: CommandOutput = {
      print: (...l) => void lines.push(...l.join("\n").split("\n")),
      note: (text, tone) => this.note(text, tone),
      rejected: () => void (rejected = true),
    };
    let more = true;
    try {
      more = await this.host.command(name, arg, out);
    } catch (err) {
      rejected = true;
      lines.push(this.host.describeError(err));
    } finally {
      if (busy) this.busy = null;
    }
    if (lines.length) this.transcript.print(lines.flatMap((l) => this.commandRows(l)));
    for (const text of busy?.queued ?? []) this.waiting.add("queue", text);
    this.replay(); // before a task starts: its message comes after the loaded ones
    if (more) this.startWaiting();
    else this.exit();
    return more && !rejected;
  }

  /** A printed line of a command, indented and word-wrapped with its own indent kept on every row. */
  private commandRows(line: string): string[] {
    const styled = line.includes("\x1b");
    const said = styled ? stripAnsi(line) : line; // a colour can start before the indent
    const indent = " ".repeat(2 + (said.length - said.trimStart().length));
    const [text, width] = [said.trimStart(), Math.max(20, this.width - indent.length)];
    if (styled) return restyle(line, (plain) => wordWrap(plain.trimStart(), width)).map((r) => indent + r);
    // Characters that a terminal may draw apart, and so wider than the words are counted: no row may run past the edge.
    const apart = stringWidth(text, true) !== stringWidth(text);
    return (apart ? wrap(text, width, true) : wordWrap(text, width)).map((r) => indent + r);
  }

  private get pickerRows(): number {
    return Math.max(3, Math.min(12, this.term.rows - 12));
  }

  /** /model: the model picker, once the lists are in; choosing runs /model and /effort (or switches in memory when `save` is false). */
  private async modelPicker(target?: string, save = true): Promise<void> {
    const { theme: t } = this.look;
    const loading: Overlay = {
      handle: (e) => void (e.kind === "key" && e.name === "escape" && (this.overlay = null)),
      render: () => ({ lines: ["  " + t.bold("Select model"), "  " + t.fg("muted", "loading the model lists…")] }),
    };
    this.overlay = loading;
    this.draw();
    const models = await this.host.models!(target);
    if (this.overlay !== loading) return;
    const info = this.host.info();
    const slash = info.model.indexOf("/");
    const currentProvider = slash > 0 ? info.model.slice(0, slash) : undefined;
    const provider = target ?? currentProvider;
    const switching = target !== undefined && target !== currentProvider;
    const id = slash < 0 || switching ? undefined : info.model.slice(slash + 1);
    // When picking a model for a specific provider (/provider or first-run setup), list only that provider's models
    // so another provider's same-named model cannot shadow it or clamp its effort levels.
    const list = target
      ? models.filter((m) => m.provider === target)
      : provider
        ? [...models.filter((m) => m.provider === provider), ...models.filter((m) => m.provider !== provider)]
        : models;
    const picker = new ModelPicker(this.look, {
      models: list,
      current: id,
      ...(provider ? { provider } : {}),
      effort: switching ? (info.preferredEffort ?? info.effort) : info.effort,
      rows: this.pickerRows,
      freeText: true,
      note: list.length ? `${list.length} models` : target ? `no list from ${target}: type an id` : "no list from the providers: type an id",
    });
    this.pick(picker, async ({ model, effort }) => {
      const chosen = model.provider || provider;
      const spec = chosen ? `${chosen}/${model.id}` : model.id;
      if (!save && this.host.setSessionModel) {
        try {
          this.transcript.print((await this.host.setSessionModel(spec, effort)).map((l) => "  " + this.look.theme.fg("muted", l)));
        } catch (err) {
          this.note(this.host.describeError(err), "warning");
        }
        return this.draw();
      }
      const accepted = await this.command("model", spec);
      if (!accepted || !effort || /\s/.test(spec)) return;
      const active = this.host.info();
      if (active.effort === undefined || active.effort === effort) return;
      // A bare id inherits the session's provider. Only Anthropic expands model aliases.
      const prefix = chosen ? `${chosen}/` : active.model.slice(0, active.model.indexOf("/") + 1);
      const expected = prefix + (prefix === "anthropic/" ? resolveModel(model.id) : model.id);
      if (active.model === spec || active.model === expected) await this.command("effort", effort);
    });
    this.draw();
  }

  /** The current /view settings. */
  private get viewSettings(): ViewSettings {
    return {
      scheme: this.schemeName,
      theme: this.themeName === "light" ? "light" : "dark",
      thinking: this.transcript.thinkingView,
      toolOutput: this.transcript.toolView,
    };
  }

  /** /view: a picker of the display settings; `/view <setting> <value>` sets one. Applied at once and saved. */
  private view(arg: string): void {
    const now = this.viewSettings;
    if (!arg.trim()) {
      const rows = (Object.keys(VIEW_ROWS) as (keyof ViewSettings)[]).map((key) => ({
        key,
        ...VIEW_ROWS[key],
        values: [...VIEW_ROWS[key].values],
        value: now[key],
      }));
      // Colours and background show at once as you move; Esc puts them back.
      const preview = (v: Record<string, string>) => {
        this.paintLook(v.scheme ?? now.scheme, (v.theme ?? now.theme) as ViewSettings["theme"]);
        this.draw();
      };
      const picker = new OptionsPicker(this.look, "View", rows, preview);
      return this.pick(
        picker,
        (v) => this.applyView({ ...now, ...(v as Partial<ViewSettings>) }),
        () => {
          this.paintLook(now.scheme, now.theme);
          this.draw();
        },
      );
    }
    const [name = "", value = ""] = arg.trim().toLowerCase().split(/\s+/);
    const key = VIEW_NAMES[name];
    const v = key === "thinking" ? thinkingView(value) : value;
    if (!key || !(VIEW_ROWS[key].values as readonly string[]).includes(v ?? ""))
      return this.note(
        `/view takes colours <name>, background dark|light, thinking full|brief|hide or tools full|brief; /view alone lists them all`,
        "warning",
      );
    this.applyView({ ...now, [key]: v });
  }

  private applyView(next: ViewSettings): void {
    // The picker may already be showing a preview of both colours and background.
    const was = { ...this.viewSettings, scheme: this.savedScheme, theme: this.savedTheme };
    this.transcript.thinkingView = next.thinking;
    this.transcript.toolView = next.toolOutput;
    this.paintLook(next.scheme, next.theme);
    const changed = (Object.keys(next) as (keyof ViewSettings)[]).filter((k) => next[k] !== was[k]);
    this.savedScheme = next.scheme;
    this.savedTheme = next.theme;
    if (!changed.length) return;
    this.host.saveView?.(Object.fromEntries(changed.map((k) => [k, next[k]])));
    const shown = (k: keyof ViewSettings) => (k === "scheme" ? (findScheme(next.scheme)?.label ?? next.scheme) : next[k]);
    this.note(changed.map((k) => `${VIEW_ROWS[k].label.toLowerCase()}: ${shown(k)}`).join(" · "));
  }

  /** Redraw with this scheme and background: the look is shared, so everything drawn from now on follows. */
  private paintLook(scheme: string, theme: ViewSettings["theme"]): void {
    this.schemeName = scheme;
    this.themeName = theme;
    this.look.theme = createTheme(theme, this.colorLevel, scheme);
  }

  /** /effort and Alt+E: the effort scale for the current model. */
  private effortPicker(): void {
    if (this.run) return this.note("effort changes wait for the task to finish (esc interrupts it)", "warning");
    const info = this.host.info();
    const off = info.effort === undefined ? "effort is not sent in compatible mode" : undefined;
    this.pick(new EffortPicker(this.look, info.model, this.host.efforts?.() ?? EFFORTS, info.effort, off), (level) => this.command("effort", level));
  }

  /** /provider: the form in the input's place; then the provider is set up, and the model picker opens when it has no model yet. */
  private providerForm(): void {
    if (this.run) return this.note("/provider waits for the task to finish (esc interrupts it)", "warning");
    const got = this.host.providers?.();
    if (!got || !this.host.configureProvider) return;
    this.overlay = new ProviderForm(this.look, got.list, this.formHost(got.credentialsFile), (r) => void this.providerDone(r));
  }

  private formHost(credentialsFile: string): FormHost {
    return {
      credentialsFile,
      models: this.host.endpointModels ?? (async () => ({ models: [] })),
      redraw: () => this.draw(),
    };
  }

  /** Set a provider up, or use one that is ready, by name. */
  private async providerDone(r: ProviderSetup | string | null): Promise<void> {
    this.overlay = null;
    if (!r) return this.draw();
    try {
      const { lines, pick } = await (typeof r === "string" ? this.host.useProvider!(r) : this.host.configureProvider!(r));
      this.transcript.print(lines.map((l) => "  " + this.look.theme.fg("muted", l)));
      if (pick) await this.modelPicker(typeof r === "string" ? r : r.name, typeof r === "string" ? true : r.save);
    } catch (err) {
      this.note(this.host.describeError(err), "warning");
    }
    this.draw();
  }

  private firstRunSetup(o: NonNullable<InteractiveOptions["firstRun"]>, platform: string): void {
    const { list = [], credentialsFile = "" } = this.host.providers?.() ?? {};
    const own = list.filter((p) => !p.builtin);
    // An official API whose key is set already can be chosen as it is.
    const ready = o.official ? list.filter((p) => p.builtin && p.keySet) : [];
    if (o.official?.anthropic) ready.push({ name: "anthropic", api: "anthropic", builtin: true, keySet: true, ownURL: false });
    this.overlay = new Setup(this.look, o.home, platform, [...own, ...ready], o.problem, (r) => {
      if (r?.kind !== "own") return void this.setupDone(r);
      const { provider } = r;
      if (typeof provider !== "string" && provider.keySet) return void this.providerDone(provider.name);
      // The /provider form; Esc at its first step comes back here.
      const done = (p: ProviderSetup | null) => (p ? void this.providerDone(p) : this.firstRunSetup(o, platform));
      this.overlay = new ProviderForm(this.look, own, this.formHost(credentialsFile), done, provider);
    });
  }

  /** After the first-run setup: quit with directions, or take the key and pick the default model. */
  private async setupDone(r: Exclude<SetupResult, { kind: "own" }> | null): Promise<void> {
    this.overlay = null;
    if (!r) return this.exit();
    if (r.kind === "env") {
      this.transcript.print(envHelp(r.provider, process.platform).map((l) => "  " + l));
      return this.exit();
    }
    try {
      this.transcript.print((await this.host.setup!(r)).map((l) => "  " + this.look.theme.fg("muted", l)));
    } catch (err) {
      return this.note(this.host.describeError(err), "warning");
    }
    await this.modelPicker(r.provider, r.save);
  }

  /** Show a picker in the input's place; `done` gets the chosen value. Esc or Ctrl+C closes it. */
  private pick<T>(
    p: { handle(e: InputEvent): PickerResult<T>; render: Overlay["render"] },
    done: (value: T) => unknown,
    cancelled?: () => void,
  ): void {
    this.overlay = {
      render: (w) => p.render(w),
      handle: (e) => {
        const r = p.handle(e);
        if (r?.kind === "cancel" || r?.kind === "select") this.overlay = null;
        if (r?.kind === "cancel") cancelled?.();
        if (r?.kind === "select") void done(r.value);
      },
    };
  }

  /** Draw a loaded conversation, then a rule under it. */
  private replay(): void {
    const events = this.host.replay?.();
    if (!events?.length) return;
    const { theme: t, glyphs: g } = this.look;
    for (const event of events) this.transcript.push({ agent: "agent", time: Date.now(), event });
    this.transcript.flush();
    this.transcript.print([t.fg("muted", `${g.horizontal.repeat(2)} resumed ${g.horizontal.repeat(Math.max(0, this.width - 11))}`)]);
  }

  private note(text: string, tone: "muted" | "warning" = "muted"): void {
    this.transcript.print([this.look.theme.fg(tone, text)]);
    this.draw();
  }

  // ---------- keys ----------

  /**
   * Whether `prompt` came up while the user was typing: a "y" meant for the input box, or for the question before,
   * must not answer it. It takes keys once the keyboard has rested.
   */
  private unsettled(prompt: ApprovalPrompt | QuestionPrompt | undefined): boolean {
    const now = Date.now();
    const rested = now - this.restingSince;
    this.restingSince = now;
    if (prompt && prompt !== this.asking && rested < this.settle) return true;
    this.asking = prompt;
    return false;
  }

  private input(e: InputEvent): void {
    if (e.kind === "reply") return;
    if (this.pager) {
      if (e.kind === "key" && ((e.ctrl && e.name === "c") || this.pager.key(e, this.term.rows) === "close")) this.closePager();
      return this.frames.flush();
    }
    const prompt = this.prompts[0];
    if (this.overlay && !prompt) {
      if (e.kind === "key" && e.ctrl && e.name === "c") {
        this.overlay.cancel?.();
        this.overlay = null;
      } else this.overlay.handle(e);
      return this.frames.flush();
    }
    if (e.kind === "key" && e.ctrl && e.name === "c") return this.ctrlC();
    if (this.unsettled(prompt)) return;
    if (e.kind === "paste") {
      if (prompt) prompt.paste(e.text);
      else this.completer.handle(e);
      return this.frames.flush();
    }
    if (prompt instanceof QuestionPrompt) {
      const a = prompt.key(e);
      if (a) this.reply(prompt, a);
      return this.frames.flush();
    }
    if (prompt) {
      const a = prompt.key(e);
      if (a) this.answer(prompt, a);
      return this.frames.flush();
    }
    this.key(e);
    this.frames.flush();
  }

  /** Ctrl+O: every tool output and thinking block unfolded, full screen. Ctrl+O or Esc folds it back. */
  private openPager(): void {
    if (!this.transcript.printed) return this.note("nothing to expand yet");
    this.pager = new Pager({
      look: this.look,
      title: "Expanded view · every tool output and thinking in full",
      rows: () => this.transcript.expanded(),
      version: () => this.transcript.printed,
    });
    this.term.write(ALT_SCREEN.enter);
    this.draw();
  }

  private closePager(): void {
    this.pager = null;
    this.term.write(ALT_SCREEN.leave);
    // The main screen comes back as it was; the live region is drawn again, with what arrived meanwhile.
    this.screen.redraw();
    this.draw();
  }

  private ctrlC(): void {
    if (this.prompts.length || this.run) return this.interrupt();
    if (!this.editor.empty) return void (this.editor.clear(), this.draw());
    if (Date.now() - this.exitArmed < 2000) return this.exit();
    this.exitArmed = Date.now();
    this.draw();
  }

  /** A key the input box didn't take; what it means is in keymap.ts. */
  private key(k: Key): void {
    const ed = this.editor;
    const sheet = this.sheet;
    this.sheet = false;
    const menu = this.completer.open;
    const intent = intentOf(k);
    switch (intent) {
      case "effort":
        return this.effortPicker();
      case "cycle-mode":
        this.mode = this.modes[(this.modes.indexOf(this.mode) + 1) % this.modes.length]!;
        return;
      case "stop":
        if (this.run && !menu) return this.interrupt();
        break;
      case "history": {
        // ↑ on an empty input takes the last queued message back to edit.
        const last = ed.empty && !menu ? this.waiting.takeBack() : undefined;
        if (last !== undefined) return void ed.setText(last);
        break;
      }
      case "expand":
        return this.openPager();
      case "redraw":
        return this.screen.redraw();
      case "shortcuts":
        if (ed.empty) return void (this.sheet = !sheet);
        break;
      case undefined:
        // The second Enter: on the empty input, with a message that waits, stop the task and send it now.
        if (k.name === "enter" && !k.ctrl && !k.alt && !k.shift && ed.empty && !menu && this.run && this.waiting.any(this.atOnce)) {
          this.waiting.sendNow();
          return this.interrupt();
        }
        break;
      // While busy Ctrl+Enter does what Enter does not; when idle it just sends. It is Enter to the editor.
      case "send-other":
        k = { ...k, ctrl: false, alt: false, shift: false };
        break;
    }
    const r = this.completer.handle(k);
    if (r === null && intent === "exit" && ed.empty) return this.exit();
    if (r?.kind !== "submit") return;
    const text = r.mode === "shell" ? `Run this shell command and show me its output: ${r.text}` : r.text;
    if (!this.run || parseLine(text).kind === "command") return this.submit(text);
    if (this.historyFile) appendHistory(this.historyFile, text);
    // While the agent only waits for its workers, a message goes to it at once: queued, it would wait for all of them.
    const steer = !namesSkill(text) && ((this.enter === "steer") !== (intent === "send-other") || this.atOnce);
    this.waiting.add(steer ? "steer" : "queue", text);
    if (steer) this.run.run.send({ type: "steer", content: this.approvals.task(text) });
  }

  /** The agent only waits for its swarm's workers, and takes at once what it is sent. */
  private get atOnce(): boolean {
    return this.host.swarm?.()?.waiting === true;
  }

  /** True when the terminal cannot tell Ctrl+Enter from Enter (the hints show the fallbacks). */
  private get legacyKeys(): boolean {
    return this.term.keyboard === "legacy";
  }

  // ---------- drawing ----------

  /** Ask for a frame (see Frames). */
  private draw(): void {
    if (this.prompts[0] !== this.shown) {
      this.shown = this.prompts[0];
      this.restingSince = Date.now();
    }
    if (!this.ended) this.frames.request();
  }

  /** Ms until the next frame is needed: soon while text is revealed, at the spinner's pace while busy. */
  private nextFrame(): number {
    if (this.ended) return Infinity;
    if (this.transcript.revealing) return 16;
    const now = Date.now();
    const spin = this.look.glyphs.spinnerInterval;
    if (this.run && this.shimmering) return 50;
    if (this.run || this.transcript.active) return spin - (now % spin);
    const notice = this.exitArmed + 2000 - now;
    return notice > 0 ? notice + 1 : Infinity;
  }

  /** Spinner frame, from the clock, so a skipped frame never slows the spinner. */
  private get frame(): number {
    return Math.floor(Date.now() / this.look.glyphs.spinnerInterval);
  }

  private rowsDrawn = 0;
  private revealed = 0;

  /** True while the status verb shimmers: a task runs, nothing waits for the user, motion is on, the colours allow it. */
  private get shimmering(): boolean {
    return !this.still && this.look.theme.level >= 2 && !this.prompts.length;
  }

  /** The row above the input while a task runs. `Sending` shows only after 300 ms: before that, the spinner alone. */
  private phase(start: number): string {
    const now = Date.now();
    const p = this.transcript.phase();
    const waiting = p.waiting || this.prompts.length > 0;
    const asking = this.prompts[0] instanceof QuestionPrompt;
    const verb = waiting
      ? asking
        ? "Waiting for your answer"
        : "Waiting for approval"
      : this.host.swarm?.()?.waiting
        ? "Waiting for workers"
        : p.verb === "Sending" && now - Math.max(p.since, start) < 300
          ? ""
          : p.verb;
    const tokens = this.transcript.outputTokens;
    if (!verb) return phaseLine({ verb: "", ms: now - start, frame: this.frame }, this.look).replace(/ \S*$/, "");
    const paint = this.shimmering ? (v: string) => shimmer(v, now, this.look.theme) : undefined;
    return phaseLine({ verb, ms: now - start, tokens, frame: this.frame, waiting, paint }, this.look);
  }

  private paint(): void {
    if (this.ended) return;
    this.written = 0;
    this.revealed = this.transcript.tick();
    if (this.pager) {
      const rows = this.pager.render(this.width, this.term.rows);
      this.term.write(`\x1b[?2026h\x1b[H${rows.map((r) => `${r}\x1b[0m\x1b[K`).join("\r\n")}\x1b[J\x1b[?2026l`);
      return;
    }
    if (this.frameLog && !this.firstText && this.transcript.active) (this.firstText = true), this.frameLog.mark("first-visible-live");
    const w = this.width;
    const { theme: t, glyphs: g } = this.look;
    const rows = [...this.transcript.live(w, this.frame, this.term.rows), ""];
    if (this.header) {
      // The start card is part of the live region, so it follows the window; a window too short for it and
      // the input gets it in the scrollback instead. Two blank rows go above it: some terminals (xterm.js)
      // move the cursor down by the rows that reflow below it too, so the redraw after a shrink can start a
      // row or two low, and what it leaves above must be blank, not a strip of the old card.
      const head = this.header(this.term.columns, this.term.rows);
      if (head.length + 10 > this.term.rows) this.commitHeader();
      else rows.unshift("", "", ...head);
    }
    if (this.run) {
      rows.push(this.phase(this.run.start));
      for (const x of this.host.swarm?.()?.workers ?? []) rows.push(t.fg("muted", truncate(`  ${g.followUp} ${x.name}: ${x.doing}`, w, g.ellipsis)));
    }
    rows.push(...this.waiting.rows(w, this.look, this.atOnce));
    let cursor: { row: number; col: number } | undefined;
    const prompt = this.prompts[0];
    if (prompt) {
      const p = prompt.rows(w, Math.max(8, this.term.rows - 2));
      if (p.cursor) cursor = { row: rows.length + p.cursor.row, col: p.cursor.col };
      rows.push(...p.rows);
    } else if (this.overlay) {
      const o = this.overlay.render(w);
      rows.push(this.look.theme.fg("rule", this.look.glyphs.horizontal.repeat(w)));
      if (o.cursor) cursor = { row: rows.length + o.cursor.row, col: o.cursor.col };
      rows.push(...o.lines);
    } else {
      this.editor.busy = !!this.run;
      const box = this.editor.render(w);
      cursor = { row: rows.length + box.cursor.row, col: box.cursor.col };
      rows.push(...box.lines);
      rows.push(...this.completer.render(w));
      if (this.sheet) rows.push(...shortcutsSheet(w, this.look, shortcuts(this.legacyKeys, this.enter)));
    }
    rows.push(this.status(w));
    this.rowsDrawn = rows.length;
    this.screen.render(rows, cursor);
  }

  private status(w: number): string {
    const info = this.host.info();
    const used = this.transcript.usage;
    return statusLine(
      {
        mode: this.mode,
        model: info.model,
        effort: info.effort,
        // The agent's own count when the host gives it; otherwise the size of the last request.
        ...(info.usage
          ? used.total || !info.usage.estimated
            ? contextShare(info.usage)
            : {}
          : { context: info.contextWindow && used.context ? (100 * used.context) / info.contextWindow : undefined }),
        tokens: used.total || undefined,
        // An approval prompt has its own keys; the busy ones would not apply to it.
        keys: this.run ? (this.prompts.length ? [[]] : busyKeys(this.legacyKeys, this.atOnce, this.enter, this.waiting.queued)) : undefined,
        notice: Date.now() - this.exitArmed < 2000 ? "press ctrl+c again to exit" : undefined,
        hint: this.editor.mode === "shell" ? "shell command · backspace leaves shell mode" : MODE_HINT[this.mode],
      },
      w,
      this.look,
    );
  }
}

// Safe interaction callbacks (approvals, ask_user, swarm notices, permission mode) created before AgentSession
// so startup paths and hooks hit headless defaults until a mode binds its own handlers.
import type { AskUser } from "@pure-agent/core";
import type { Mode } from "@pure-agent/tui";
import { protectedDenial } from "../session/protected-paths.js";
import type { Approve } from "./context.js";

/** The tool result of a write/exec call nobody is there to approve. */
export const HEADLESS_DENIAL =
  "Nobody can approve this in a non-interactive run, so it was denied. Don't retry it; continue without it, or say what is needed (run again with --allow).";

/** The reason returned by ask_user when no interactive front end is attached. */
export const HEADLESS_DISMISSAL = "Nobody can answer questions in this run.";

/** Mode-specific interaction handlers bound once a front end starts (line prompt, TUI, or --rpc). */
export interface InteractionHandlers {
  approve: Approve;
  askUser: AskUser;
  swarmNote: (text: string) => void;
  /** Returns the active permission mode; defaults to "ask" until a mode binds its Approvals state. */
  permissionMode: () => Mode;
}

const HEADLESS_APPROVE: Approve = (_call, _tool, _signal, opts) => ({
  deny: (opts?.ask && protectedDenial(opts.ask)) || HEADLESS_DENIAL,
});

const HEADLESS_ASK_USER: AskUser = () => ({ dismissed: true, reason: HEADLESS_DISMISSAL });
const NOOP_SWARM_NOTE = (): void => {};
const DEFAULT_PERMISSION_MODE = (): Mode => "ask";

/**
 * Holds interactive callbacks with safe headless defaults until a mode binds its own handlers.
 * Created before AgentSession so composition flows strictly one way: InteractionGate -> AgentSession -> ModeContext.
 */
export class InteractionGate {
  private handlers: InteractionHandlers;

  constructor(initial: Partial<InteractionHandlers> = {}) {
    this.handlers = {
      approve: initial.approve ?? HEADLESS_APPROVE,
      askUser: initial.askUser ?? HEADLESS_ASK_USER,
      swarmNote: initial.swarmNote ?? NOOP_SWARM_NOTE,
      permissionMode: initial.permissionMode ?? DEFAULT_PERMISSION_MODE,
    };
  }

  /** Stable approval callback forwarding to the currently bound handler. */
  readonly approve: Approve = (call, tool, signal, opts) => this.handlers.approve(call, tool, signal, opts);

  /** Stable ask_user callback forwarding to the currently bound handler. */
  readonly askUser: AskUser = (questions, signal) => this.handlers.askUser(questions, signal);

  /** Stable swarm worker notice callback forwarding to the currently bound handler. */
  readonly swarmNote = (text: string): void => this.handlers.swarmNote(text);

  /** Stable permission-mode reader forwarding to the currently bound handler, defaulting to "ask". */
  readonly permissionMode = (): Mode => this.handlers.permissionMode();

  /** Bind one or more mode-specific handlers immutably. Ignores self-referential gate wrappers. */
  bind(next: Partial<InteractionHandlers>): void {
    this.handlers = {
      approve: next.approve && next.approve !== this.approve ? next.approve : this.handlers.approve,
      askUser: next.askUser && next.askUser !== this.askUser ? next.askUser : this.handlers.askUser,
      swarmNote: next.swarmNote && next.swarmNote !== this.swarmNote ? next.swarmNote : this.handlers.swarmNote,
      permissionMode: next.permissionMode && next.permissionMode !== this.permissionMode ? next.permissionMode : this.handlers.permissionMode,
    };
  }

  /**
   * Wire a ModeContext so reading/writing ctx.approve, ctx.askUser, and ctx.swarmNote updates this gate
   * directly, and read the active permission mode from ctx.approvals.
   */
  attach(ctx: { approve: Approve; askUser: AskUser; swarmNote: (text: string) => void; approvals: { readonly mode: Mode } }): void {
    Object.defineProperties(ctx, {
      approve: { enumerable: true, configurable: true, get: () => this.handlers.approve, set: (approve: Approve) => this.bind({ approve }) },
      askUser: { enumerable: true, configurable: true, get: () => this.handlers.askUser, set: (askUser: AskUser) => this.bind({ askUser }) },
      swarmNote: {
        enumerable: true,
        configurable: true,
        get: () => this.handlers.swarmNote,
        set: (swarmNote: (text: string) => void) => this.bind({ swarmNote }),
      },
    });
    this.bind({ permissionMode: () => ctx.approvals.mode });
  }
}

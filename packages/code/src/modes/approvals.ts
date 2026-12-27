// The approvals of one front end: its permission mode, the "always" rules the user has given it, and the calls that wait
// for an answer. The TUI and --rpc both decide by this, for the agent's own calls, its sub-agents' and its workers'.
import type { Content, Envelope, Input, Permission, ToolCall } from "@pure-agent/core";
import { type Always, alwaysOf, type ApprovalAnswer, type CommandRule, commandRules, type Mode, rulesAllow } from "@pure-agent/tui";
import { asksEachTime } from "../session/swarm-options.js";
import { decide, taskIn } from "./permission-mode.js";

/** What the model gets for a call that the user refused with a reason: the reason alone would not say that it never ran. */
const refusal = (reason: string): string => `The user refused this call, so it did not run. Their reason: ${reason}`;

/** A call that asks, as the front end gets it. */
type Ask = Extract<Envelope["event"], { type: "approval_request" }>;

/** What the gate knew of a call that it let ask, and the request does not say. */
interface About {
  /** The worker whose call it is. */
  from?: string;
  /** It asks because a worker's MCP calls do, each time: the request's `reason` is then not a hook's. */
  eachTime?: boolean;
  /** The user lets its tool ask in plan mode (see decide). */
  asksInPlan?: boolean;
}

/** A call that waits for the user. `offered`: whether it asked with an "always", which an answer can only then mean. */
type Waiting = About & { request: Ask; offered: boolean };

/** Why a call that asks in plan mode has no "always": the mode is there so that nothing runs unasked. */
const EACH_TIME_IN_PLAN = "in plan mode this tool asks each time";

/** The command of a shell call; undefined for any other call. */
const commandOf = (call: Pick<ToolCall, "name" | "input">): string | undefined => {
  const command = (call.input as { command?: unknown } | null)?.command;
  return call.name === "shell" && typeof command === "string" ? command : undefined;
};

/**
 * Whether shell commands run in bash, the shell whose commands the rules take apart. The executor calls every shell but
 * PowerShell "bash", so the one the user has `configured` must be named so too: fish and zsh read quotes differently.
 */
export const isBash = (shell: string, configured?: string): boolean =>
  shell === "bash" && (configured === undefined || /(^|[\\/])bash(\.exe)?$/i.test(configured));

/** Mode, rules and waiting calls. The rules hold as long as this object: they are never saved. */
export class Approvals {
  #mode: Mode;
  private readonly rules: CommandRule[] = [];
  private readonly tools = new Set<string>();
  private readonly waiting = new Map<string, Waiting>();
  /** Of the calls that the gate just let ask, until they do. */
  private readonly about = new Map<string, About>();

  /**
   * `send` gives an answer to the running task. `bash`: see isBash. `onMode` is called with each new mode, "always" for
   * edits included. `onlyReads` gives the check of the commands that plan mode runs, as things are now (see
   * planCommands); without one, it runs none.
   */
  constructor(
    private readonly send: (answer: Extract<Input, { type: "approve" }>) => void,
    readonly bash: boolean,
    mode: Mode = "ask",
    private readonly onMode?: (mode: Mode) => void,
    readonly onlyReads?: () => ((command: string) => boolean) | undefined,
  ) {
    this.#mode = mode;
  }

  /** What "always" would cover for a call that asks; undefined when it asks each time. */
  always(request: Ask): Always | undefined {
    return this.#mode === "plan" ? undefined : alwaysOf(request, this.bash);
  }

  /** A request, before `ask` gets it, as the user is to see it: one that plan mode lets ask says why there is no "always". */
  shown(request: Ask): Ask {
    const each = this.#mode === "plan" && !request.reason && this.about.get(request.id)?.asksInPlan;
    return each ? { ...request, reason: EACH_TIME_IN_PLAN } : request;
  }

  get mode(): Mode {
    return this.#mode;
  }

  /** The mode for the calls checked from now on. Those that wait stay as they are until `settle`. */
  set mode(mode: Mode) {
    this.#mode = mode;
    this.onMode?.(mode);
  }

  /** A task as the model gets it in this mode: what its note says of commands is what the gate does. */
  task(content: Content): Content {
    return taskIn(this.#mode, content, this.#mode === "plan" && this.onlyReads?.() !== undefined);
  }

  /**
   * The gate, for the agent's canUseTool: what the mode says (see decide), but a call that an "always" rule covers runs
   * where the mode would ask. No rule covers a call that a hook asks about (`hookAsk`), one of a worker (`from`) that asks each
   * time, nor one that asks in plan mode, as `asksInPlan` lets it. A worker's command never runs unasked in plan mode: hooks that
   * it read when it started are not known here.
   */
  gate(
    permission: Permission,
    call: Pick<ToolCall, "name" | "input"> & { id?: string },
    hookAsk?: string,
    from?: string,
    asksInPlan = false,
  ): ReturnType<typeof decide> {
    // What a call before it left under this id, of a worker that ended before it could ask, is not about this one.
    if (call.id !== undefined) this.about.delete(call.id);
    const command = this.#mode === "plan" && !hookAsk && from === undefined ? commandOf(call) : undefined;
    const reads = command === undefined ? undefined : this.onlyReads?.()?.(command);
    const decision = decide(this.#mode, permission, hookAsk, { asksInPlan, onlyReads: reads });
    if (decision !== "ask") return decision;
    const eachTime = !hookAsk && asksEachTime(call.name, from) !== undefined;
    if (!hookAsk && !eachTime && this.#mode !== "plan" && this.covered(call)) return true;
    if (call.id !== undefined && (from !== undefined || asksInPlan)) this.about.set(call.id, { from, eachTime, asksInPlan });
    return "ask";
  }

  /** Whether an "always" rule covers a call. */
  private covered(call: Pick<ToolCall, "name" | "input">): boolean {
    if (this.tools.has(call.name)) return true;
    const command = commandOf(call);
    return command !== undefined && rulesAllow(this.rules, command, this.bash);
  }

  /**
   * A call asks. Answered at once when the mode or a rule changed since the gate said "ask"; else it waits, and the
   * result is true. While another call waits under its id, an answer could not say which it is for: it is refused, and as the
   * refusal cannot say so either, the first may be. Core gives no two calls one id.
   */
  ask(request: Ask): boolean {
    const about = this.about.get(request.id);
    this.about.delete(request.id);
    if (this.waits(request.id)) {
      this.send({ type: "approve", id: request.id, allow: false, reason: "Another call with the same id waits for an answer." });
      return false;
    }
    const waiting = { ...about, request, offered: this.always(request) !== undefined };
    this.waiting.set(request.id, waiting);
    this.decideAgain(waiting);
    return this.waits(request.id);
  }

  /** Whether a call still waits for the user. */
  waits(id: string): boolean {
    return this.waiting.has(id);
  }

  /** A call was answered without the user: the agent that asked was stopped. */
  drop(id: string): void {
    this.waiting.delete(id);
  }

  /** The task is over, and nothing of it waits any more. */
  clear(): void {
    this.waiting.clear();
    this.about.clear();
  }

  /**
   * The user's answer to a call; one for a call that does not wait goes nowhere. "always" remembers the rule of the call
   * that waits, and answers the others that it covers.
   */
  answer(id: string, { reason, ...answer }: ApprovalAnswer): void {
    this.reply(id, { ...answer, ...(!answer.allow && reason?.trim() ? { reason: refusal(reason) } : {}) });
  }

  /** The same for an answer whose reason is in the words for the model already, as a worker gets it from its lead. */
  reply(id: string, { allow, always, reason }: ApprovalAnswer): void {
    const waiting = this.waiting.get(id);
    if (!waiting) return;
    this.waiting.delete(id);
    const remembered = allow && always && waiting.offered && this.remember(waiting.request);
    this.send({ type: "approve", id, allow, ...(reason ? { reason } : {}) });
    if (remembered) this.settle();
  }

  /** Decide the waiting calls again, after a change of the mode: what still has to be asked goes on waiting. */
  settle(): void {
    for (const waiting of [...this.waiting.values()]) this.decideAgain(waiting);
  }

  /**
   * The tools whose names start with `prefix` are gone, and others may come under these names: an "always" for them no longer
   * counts, and the calls of them that wait are refused.
   */
  forgetTools(prefix: string): void {
    for (const name of [...this.tools]) if (name.startsWith(prefix)) this.tools.delete(name);
    for (const { request } of [...this.waiting.values()])
      if (request.name.startsWith(prefix))
        this.reply(request.id, { allow: false, reason: "The server of this tool was closed or changed. The user did not decide about the call." });
  }

  /** Refuse every waiting call. */
  denyAll(reason: string): void {
    for (const id of [...this.waiting.keys()]) this.reply(id, { allow: false, reason });
  }

  private decideAgain({ request: { id, name, input, permission, reason }, from, eachTime, asksInPlan }: Waiting): void {
    const now = this.gate(permission, { name, input }, eachTime ? undefined : reason, from, asksInPlan);
    if (now !== "ask") this.reply(id, now === true ? { allow: true } : { allow: false, reason: now.deny });
  }

  /** Add the rule that "always" stands for; false when there is none for this call: it asks each time. */
  private remember(request: Ask): boolean {
    const always = this.always(request);
    if (!always) return false;
    if (always.kind === "commands" || always.kind === "exact") this.rules.push(...commandRules(commandOf(request) ?? "", this.bash));
    else if (always.kind === "edits" && this.#mode === "ask") this.mode = "accept-edits";
    else this.tools.add(request.name);
    return true;
  }
}

// The approvals of one front end: its permission mode, the "always" rules the user has given it, and the calls that wait
// for an answer. The TUI and --rpc both decide by this, for the agent's own calls, its sub-agents' and its workers'.
import type { Envelope, Input, Permission, ToolCall } from "@pure-agent/core";
import { type Always, alwaysOf, type ApprovalAnswer, type CommandRule, commandRules, type Mode, rulesAllow } from "@pure-agent/tui";
import { decide } from "./permission-mode.js";

/** What the model gets for a call that the user refused with a reason: the reason alone would not say that it never ran. */
const refusal = (reason: string): string => `The user refused this call, so it did not run. Their reason: ${reason}`;

/** A call that waits for the user. */
type Waiting = Extract<Envelope["event"], { type: "approval_request" }>;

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

  /**
   * `send` gives an answer to the running task. `bash`: see isBash. `onMode` is called with each new mode, "always" for
   * edits included.
   */
  constructor(
    private readonly send: (answer: Extract<Input, { type: "approve" }>) => void,
    readonly bash: boolean,
    mode: Mode = "ask",
    private readonly onMode?: (mode: Mode) => void,
  ) {
    this.#mode = mode;
  }

  /** What "always" would cover for a call that asks; undefined when a hook asks. */
  always(request: Waiting): Always | undefined {
    return alwaysOf(request, this.bash);
  }

  get mode(): Mode {
    return this.#mode;
  }

  /** The mode for the calls checked from now on. Those that wait stay as they are until `settle`. */
  set mode(mode: Mode) {
    this.#mode = mode;
    this.onMode?.(mode);
  }

  /**
   * The gate, for the agent's canUseTool: what the mode says (see decide), but a call that an "always" rule covers runs
   * where the mode would ask. No rule covers a call that a hook asks about (`hookAsk`).
   */
  gate(permission: Permission, call: Pick<ToolCall, "name" | "input">, hookAsk?: string): ReturnType<typeof decide> {
    const decision = decide(this.#mode, permission, hookAsk);
    if (decision !== "ask" || hookAsk) return decision;
    if (this.tools.has(call.name)) return true;
    const command = commandOf(call);
    return command !== undefined && rulesAllow(this.rules, command, this.bash) ? true : "ask";
  }

  /**
   * A call asks. Answered at once when the mode or a rule changed since the gate said "ask"; else it waits, and the
   * result is true. While another call waits under its id, an answer could not say which it is for: it is refused, and as the
   * refusal cannot say so either, the first may be. Core gives no two calls one id.
   */
  ask(request: Waiting): boolean {
    if (this.waits(request.id)) {
      this.send({ type: "approve", id: request.id, allow: false, reason: "Another call with the same id waits for an answer." });
      return false;
    }
    this.waiting.set(request.id, request);
    this.decideAgain(request);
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
    const request = this.waiting.get(id);
    if (!request) return;
    this.waiting.delete(id);
    const remembered = allow && always && this.remember(request);
    this.send({ type: "approve", id, allow, ...(reason ? { reason } : {}) });
    if (remembered) this.settle();
  }

  /** Decide the waiting calls again, after a change of the mode: what still has to be asked goes on waiting. */
  settle(): void {
    for (const request of [...this.waiting.values()]) this.decideAgain(request);
  }

  /**
   * The tools whose names start with `prefix` are gone, and others may come under these names: an "always" for them no longer
   * counts, and the calls of them that wait are refused.
   */
  forgetTools(prefix: string): void {
    for (const name of [...this.tools]) if (name.startsWith(prefix)) this.tools.delete(name);
    for (const { id, name } of [...this.waiting.values()])
      if (name.startsWith(prefix))
        this.answer(id, { allow: false, reason: "The server of this tool was closed or changed. The user did not decide about the call." });
  }

  /** Refuse every waiting call. */
  denyAll(reason: string): void {
    for (const id of [...this.waiting.keys()]) this.reply(id, { allow: false, reason });
  }

  private decideAgain({ id, name, input, permission, reason }: Waiting): void {
    const now = this.gate(permission, { name, input }, reason);
    if (now !== "ask") this.reply(id, now === true ? { allow: true } : { allow: false, reason: now.deny });
  }

  /** Add the rule that "always" stands for; false when there is none for this call (a hook asked). */
  private remember(request: Waiting): boolean {
    const always = this.always(request);
    if (!always) return false;
    if (always.kind === "commands" || always.kind === "exact") this.rules.push(...commandRules(commandOf(request) ?? "", this.bash));
    else if (always.kind === "edits" && this.#mode === "ask") this.mode = "accept-edits";
    else this.tools.add(request.name);
    return true;
  }
}

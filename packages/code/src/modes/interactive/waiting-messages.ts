// Messages typed while a task runs that it has not taken yet: those sent to it, and those kept for after it. The TUI shows
// them above the input until they go.
import { type Look, truncate } from "@pure-agent/tui";
import { namesSkill } from "../../session/skill-prompt.js";

export class WaitingMessages {
  private items: { kind: "steer" | "queue"; text: string }[] = [];
  /** The task is being stopped so that they go now. */
  private going = false;

  /** `steer`: it was sent to the task, which takes it at its next step. `queue`: it goes after the task. */
  add(kind: "steer" | "queue", text: string): void {
    this.items.push({ kind, text });
  }

  /** The task took the first of those sent to it, or a hook refused it. */
  taken(): void {
    const i = this.items.findIndex((m) => m.kind === "steer");
    if (i >= 0) this.items.splice(i, 1);
  }

  /** Take the last queued message back, to edit it. */
  takeBack(): string | undefined {
    const i = this.items.map((m) => m.kind).lastIndexOf("queue");
    return i < 0 ? undefined : this.items.splice(i, 1)[0]!.text;
  }

  /**
   * The task only waits for work beside it: nothing is left to do before what was queued, and the wait can be long. So `send`
   * puts it into the task, in order; it throws for one that can't be.
   */
  handOver(send: (text: string) => void, failed: (err: unknown) => void): void {
    if (this.going) return;
    this.items = this.items.filter((m) => {
      if (m.kind === "steer") return true;
      try {
        send(m.text);
        m.kind = "steer";
        return true;
      } catch (err) {
        failed(err);
        return false;
      }
    });
  }

  /** Whether a message is in the queue. */
  get queued(): boolean {
    return this.items.some((m) => m.kind === "queue");
  }

  /** Whether a message waits that stopping the task would send sooner. `atOnce`: the task takes at once what is sent to it. */
  any(atOnce: boolean): boolean {
    return this.items.some((m) => m.kind === "queue" || !atOnce);
  }

  /** How many of them, from the first, are the next task. */
  private get part(): number {
    const skill = this.items.findIndex((m) => namesSkill(m.text));
    return skill < 0 ? this.items.length : Math.max(1, skill);
  }

  /** The user had the task stopped to send them. */
  sendNow(): void {
    this.going = true;
  }

  /**
   * The task is over: what waited, together, is the next one. A skill is one of its own, as its instructions go with a message
   * that begins with it; what is behind it, or it behind others, goes on waiting. `queued`: it is marked as queued, as the user
   * did not hurry it.
   */
  drain(): { text: string; queued: boolean } | undefined {
    const next = this.items.splice(0, this.part);
    this.items = this.items.map((m) => ({ ...m, kind: "queue" })); // the next task was not sent them
    const queued = !this.going && next.some((m) => m.kind === "queue");
    this.going = false;
    if (!next.length) return undefined;
    return { text: next.map((m) => m.text).join("\n\n"), queued };
  }

  /** pure ends: a row for each that was not sent, `typed` during a command as well. `kept`: the prompt history has them. */
  unsent(typed: string[], kept: boolean, width: number, { theme, glyphs }: Look): string[] {
    const label = `not sent${kept ? " (↑ brings it back next time)" : ""}:`;
    return [...this.items.map((m) => m.text), ...typed].map((text) =>
      theme.fg("warning", truncate(`${label} ${text.replace(/\s+/g, " ")}`, width, glyphs.ellipsis)),
    );
  }

  /** `atOnce` as for any(). */
  rows(width: number, { theme, glyphs }: Look, atOnce: boolean): string[] {
    const going = this.going ? this.part : 0;
    return this.items.map(({ kind, text }, i) => {
      const steer = kind === "steer" && !this.going;
      const label =
        i < going
          ? "sending now · stopping the task:"
          : steer
            ? atOnce
              ? "goes to the agent now:"
              : "goes to the task at its next step (enter stops it and sends now):"
            : "queued · once the agent is free (enter sends now · ↑ edits):";
      const row = truncate(`  ${glyphs.followUp} ${label} ${text.replace(/\s+/g, " ")}`, width, glyphs.ellipsis);
      return theme.fg(steer || i < going ? "accent" : "muted", row);
    });
  }
}

// Messages typed while a task runs that it has not taken yet: those sent to it, and those kept for after it. The TUI shows
// them above the input until they go.
import { type Look, truncate } from "@pure-agent/tui";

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

  /** Whether a message is in the queue. */
  get queued(): boolean {
    return this.items.some((m) => m.kind === "queue");
  }

  /** Whether a message waits that stopping the task would send sooner. `atOnce`: the task takes at once what is sent to it. */
  any(atOnce: boolean): boolean {
    return this.items.some((m) => m.kind === "queue" || !atOnce);
  }

  /** The user had the task stopped to send them. */
  sendNow(): void {
    this.going = true;
  }

  /** The task is over: what waited, together, is the next one. `queued`: it is marked as queued, as the user did not hurry it. */
  drain(): { text: string; queued: boolean } {
    const all = { text: this.items.map((m) => m.text).join("\n\n"), queued: this.queued && !this.going };
    this.items = [];
    this.going = false;
    return all;
  }

  /** `atOnce` as for any(). */
  rows(width: number, { theme, glyphs }: Look, atOnce: boolean): string[] {
    return this.items.map(({ kind, text }) => {
      const label = this.going
        ? "sending now · stopping the task:"
        : kind === "steer"
          ? atOnce
            ? "goes to the agent now:"
            : "goes to the task at its next step (enter stops it and sends now):"
          : "queued · after this task (enter sends now · ↑ edits):";
      const row = truncate(`  ${glyphs.followUp} ${label} ${text.replace(/\s+/g, " ")}`, width, glyphs.ellipsis);
      return theme.fg(kind === "steer" ? "accent" : "muted", row);
    });
  }
}

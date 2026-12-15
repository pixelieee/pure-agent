// /review [--uncommitted | --base <branch> | --commit <rev>] [focus…]: a read-only reviewer looks at the change
// with a fresh context and reports findings; they are shown and added to the conversation, so "fix the P1" works.
import { collectDiff, parseReviewArgs, renderReview, reviewer, reviewTask, type CollectedDiff, type Review } from "../session/review.js";
import type { SlashCommand } from "./types.js";

export const review: SlashCommand = {
  name: "review",
  args: "[--base <branch> | --commit <rev>] [focus]",
  summary: "review uncommitted changes, a branch or a commit with a fresh read-only agent",
  async run({ session, out }, arg) {
    let collected: CollectedDiff;
    let task: string;
    try {
      const { target, focus } = parseReviewArgs(arg);
      collected = await collectDiff(session.agent.executor.cwd, target);
      task = reviewTask(collected, focus);
    } catch (err) {
      return out.note((err as Error).message, "warning");
    }
    const { label } = collected;
    out.note(`reviewing ${label}…`, "muted");
    const r = await reviewer(session.agent, collected.diff).run(task);
    if (r.stopReason !== "end_turn" || r.structured === undefined)
      return out.note(r.stopReason === "interrupted" ? "review interrupted" : `the reviewer gave no valid result (${r.stopReason})`, "warning");
    const text = renderReview(label, r.structured as Review);
    out.print(text);
    session.agent.notice(text, "review");
  },
};

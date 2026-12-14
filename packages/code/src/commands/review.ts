// /review [--uncommitted | --base <branch> | --commit <rev>] [focus…]: a read-only reviewer looks at the change
// with a fresh context and reports findings; they are shown and added to the conversation, so "fix the P1" works.
import { collectDiff, parseReviewArgs, renderReview, reviewer, reviewTask, type Review } from "../session/review.js";
import type { SlashCommand } from "./types.js";

export const review: SlashCommand = {
  name: "review",
  args: "[--base <branch> | --commit <rev>] [focus]",
  summary: "review uncommitted changes, a branch or a commit with a fresh read-only agent",
  async run({ session, out }, arg) {
    let label: string;
    let task: string;
    try {
      const { target, focus } = parseReviewArgs(arg);
      const cwd = session.agent.executor.cwd;
      const diff = await collectDiff(cwd, target);
      label = diff.label;
      task = await reviewTask(cwd, diff, focus);
    } catch (err) {
      return out.note((err as Error).message, "warning");
    }
    out.note(`reviewing ${label}…`, "muted");
    const r = await reviewer(session.agent).run(task);
    if (r.stopReason !== "end_turn" || r.structured === undefined)
      return out.note(r.stopReason === "interrupted" ? "review interrupted" : `the reviewer gave no valid result (${r.stopReason})`, "warning");
    const text = renderReview(label, r.structured as Review);
    out.print(text);
    session.agent.notice(text, "review");
  },
};

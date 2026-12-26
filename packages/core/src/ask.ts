// Questions to the user from a tool (ToolContext.ask): who answers, and what counts as an answer.
import type { AgentOptions } from "./options.js";
import type { Runtime } from "./runtime.js";
import { ToolError, type Answer, type Question } from "./types.js";

/**
 * An answer as given: one list of strings per question, or else a dismissal. A malformed answer counts as a
 * dismissal, as only a literal `true` approves.
 */
export function checkAnswer(a: unknown, count: number): Answer {
  const r = (a ?? {}) as { answers?: unknown; reason?: unknown };
  const ok =
    Array.isArray(r.answers) && r.answers.length === count && r.answers.every((x) => Array.isArray(x) && x.every((v) => typeof v === "string"));
  if (ok) return { answers: structuredClone(r.answers as string[][]) };
  return typeof r.reason === "string" && r.reason ? { dismissed: true, reason: r.reason } : { dismissed: true };
}

/** ToolContext.ask for one call: ids are the call's, then #2, #3. */
export function asker(
  callId: string,
  rt: Pick<Runtime, "signal" | "ids" | "emit" | "questions" | "depth">,
  options: Pick<AgentOptions, "askUser">,
): (questions: Question[]) => Promise<Answer> {
  let n = 0;
  return async (questions: Question[]): Promise<Answer> => {
    if (rt.depth > 0) throw new ToolError("A sub-agent can't ask the user. Put the open question in your final answer instead.");
    const answerer = options.askUser;
    if (!answerer) throw new ToolError("Nobody can answer questions here. Decide yourself, and say what you assumed.");
    const cancelled = () => new ToolError("Cancelled: the user interrupted.");
    if (rt.signal.aborted) throw cancelled();
    const id = n++ ? `${callId}#${n}` : callId;
    const got = await answerer(questions, rt.signal);
    if (rt.signal.aborted) throw cancelled();
    if (got !== "client") return checkAnswer(got, questions.length);
    rt.emit({ type: "question_request", id, questions });
    return new Promise<Answer>((resolve, reject) => {
      const key = rt.ids.of(id);
      const onAbort = () => (rt.questions.delete(key), reject(cancelled()));
      rt.signal.addEventListener("abort", onAbort, { once: true });
      rt.questions.set(key, {
        count: questions.length,
        resolve: (a) => {
          rt.signal.removeEventListener("abort", onAbort);
          rt.questions.delete(key);
          resolve(a);
        },
      });
    });
  };
}

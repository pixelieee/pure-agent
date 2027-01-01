// The checklist tool: the model writes down its steps and ticks them off, and the client shows the list. Listed with
// --checklist, for a client of --rpc that draws it; the list is the input of the latest call.
import type { Hook, HookInput, HookResult, LogEvent, Tool } from "@pure-agent/core";

export const CHECKLIST = "checklist";

/** How far a step is. */
export type StepStatus = "pending" | "active" | "done";

interface Input {
  steps: { text: string; status: StepStatus }[];
}

const DESCRIPTION =
  "Show the user the steps of this task and how far each is. The user follows your work by this list, so when a task changes files or takes more than two commands, call this first, in the same response as your first other call. Leave it out only for a question or one small change. Each call gives the whole list, in order: short steps in the user's language, each something they would recognise as progress. Call it again as each step ends, together with the first call of the next one; only the last list, just before your answer, goes alone. Mark a step active when you begin it, and done only when it is finished and checked; several are active only when they really run at the same time. When the plan changes, send the new list. A step you did not finish stays as it is: never mark it done to tidy up, and say in your answer what is left.";

export const checklistTool: Tool<Input> = {
  name: CHECKLIST,
  description: DESCRIPTION,
  permission: "read",
  inputSchema: {
    type: "object",
    properties: {
      steps: {
        type: "array",
        minItems: 1,
        maxItems: 20,
        items: {
          type: "object",
          properties: {
            text: { type: "string", description: "The step, in a few words." },
            status: { type: "string", enum: ["pending", "active", "done"] },
          },
          required: ["text", "status"],
          additionalProperties: false,
        },
      },
    },
    required: ["steps"],
    additionalProperties: false,
  },
  async run({ steps }) {
    const left = steps.filter((s) => s.status !== "done").length;
    return left ? `Shown. ${left} of ${steps.length} left.` : "Shown. All done.";
  },
};

/** So many calls without a list, and the model is asked for one. */
const NO_LIST = 3;
/** So many calls since the last list with steps left, and it is asked whether the list still holds. */
const OLD_LIST = 12;

const stepsOf = (input: unknown): Partial<Input["steps"][number]>[] | undefined => {
  const steps = (input as Partial<Input> | undefined)?.steps;
  return Array.isArray(steps) ? steps : undefined;
};

/** Whether the last list in the conversation that was taken has steps left: the user still sees it, also after an interrupt or a restart. */
function hasOpenList(log: readonly LogEvent[]): boolean {
  const refused = new Set<string>(); // the calls after the place where this looks: their ids can come again before it
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i]!;
    if (e.type === "tool_result" && e.name === CHECKLIST) e.isError ? refused.add(e.id) : refused.delete(e.id);
    if (e.type !== "model_response") continue;
    for (const b of e.message.content) {
      const steps = b.type === "tool_use" && b.name === CHECKLIST && !refused.has(b.id) ? stepsOf(b.input) : undefined;
      if (steps) return steps.some((s) => s?.status !== "done");
    }
  }
  return false;
}

/**
 * Hooks that remind the model of the list: with each message of the user that finds none open, once more when it works
 * without one all the same, and once for each list that it lets grow old. Only for an agent that has the tool; its sub-agents don't count. `log`: its conversation.
 * `talks`: whether it is to say something beside the list too, asked each time.
 */
export function checklistReminder(log: () => readonly LogEvent[], talks: () => boolean = () => true): Hook[] {
  let calls = 0;
  let list: "none" | "open" | "done" = "none";
  let reminded = false;
  const count = ({ call, agent }: HookInput): HookResult => {
    if (!call || agent.includes("/")) return;
    if (call.name === CHECKLIST) {
      const steps = stepsOf(call.input);
      if (!steps) return;
      list = steps.every((s) => s?.status === "done") ? "done" : "open";
      calls = 0;
      reminded = false;
      return;
    }
    calls++;
    if (reminded || list === "done" || calls < (list === "none" ? NO_LIST : OLD_LIST)) return;
    reminded = true;
    return {
      context:
        list === "none"
          ? `The user sees no steps of this task yet. Unless your answer comes next, call \`${CHECKLIST}\` now, together with your next call, with what is done and what is left.`
          : `The user's list of steps has not changed for ${calls} calls. If a step has ended or the plan has changed, call \`${CHECKLIST}\` together with your next call.`,
    };
  };
  const again = ({ steer }: HookInput): HookResult => {
    if (steer) return;
    calls = 0;
    list = hasOpenList(log()) ? "open" : "none";
    reminded = false;
    if (list === "none")
      return {
        context: talks()
          ? `If this takes more than one small change to files, or more than two calls, your first response has three parts: a sentence or two to the user as text, saying what you understood and what you do first; then \`${CHECKLIST}\`; then your first other call. The text is required, also where earlier responses in this conversation had none, unless the user asked for no text. Write the text, the steps and the \`description\` of each command in the language of this message.`
          : `If this takes more than one small change to files, or more than two calls, begin with \`${CHECKLIST}\`, in the same response as your first other call. Write the steps and the \`description\` of each command in the language of this message.`,
      };
  };
  const name = "checklist";
  return [
    { name, event: "PostToolUse", run: count },
    { name, event: "PostToolUseFailure", run: (i) => (i.call?.name === CHECKLIST ? undefined : count(i)) },
    { name, event: "UserPromptSubmit", run: again },
  ];
}

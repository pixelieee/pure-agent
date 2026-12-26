// The checklist tool: the model writes down its steps and ticks them off, and the client shows the list. Listed with
// --checklist, for a client of --rpc that draws it; the list is the input of the latest call.
import type { Tool } from "@pure-agent/core";

export const CHECKLIST = "checklist";

/** How far a step is. */
export type StepStatus = "pending" | "active" | "done";

interface Input {
  steps: { text: string; status: StepStatus }[];
}

const DESCRIPTION =
  "Show the user the steps of this task and how far each is. The user follows your work by this list, so when a task changes files or takes more than two commands, call this first, in the same response as your first other call. Leave it out only for a question or one small change. Each call gives the whole list, in order: short steps in the user's language, each something they would recognise as progress. Call it again as each step ends, together with the first call of the next one, never alone. Mark a step active when you begin it, and done only when it is finished and checked; several are active only when they really run at the same time. When the plan changes, send the new list. Before your answer, send the list as it stands. A step you did not finish stays as it is: never mark it done to tidy up, and say in your answer what is left.";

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

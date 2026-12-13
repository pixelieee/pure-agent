// The ask_user tool: the model asks the user up to four questions with options and waits for the answers.
// Listed only where someone can answer (see main.ts); the asking itself is ToolContext.ask in the core.
import { ToolError, type Answer, type Question, type Tool } from "@pure-agent/core";

export const ASK_USER = "ask_user";

interface Input {
  questions: { question: string; header: string; options: { label: string; description?: string }[]; multi_select?: boolean }[];
}

const DESCRIPTION =
  "Ask the user up to four questions, each with two to four options, and wait for the answers. Use it when the answer changes what you do next and you can't find it out yourself: a choice between approaches, a preference, or a requirement the task leaves open. Don't use it for anything you can learn by reading files or running a command, for choices you can reasonably make yourself, or to ask permission for an action: calls that need approval are asked about separately. Put the option you recommend first and add \"(Recommended)\" to its label. The user can always type their own answer, so don't add an \"Other\" option. If the questions are dismissed, decide yourself and don't ask again.";

const DECIDE = "Decide yourself, and don't ask them again.";

/** The tool result for an answer. */
export function formatAnswer(questions: readonly { question: string }[], answer: Answer): string {
  if ("dismissed" in answer)
    return answer.reason
      ? `The questions were dismissed: ${answer.reason} ${DECIDE}`
      : `The user dismissed the questions without answering. ${DECIDE}`;
  const lines = questions.map((q, i) => {
    const a = answer.answers[i] ?? [];
    return `"${q.question}" → ${a.length ? a.join(", ") : "(skipped)"}`;
  });
  return ["The user answered:", ...lines].join("\n");
}

export const askUserTool: Tool<Input> = {
  name: ASK_USER,
  description: DESCRIPTION,
  permission: "read",
  inputSchema: {
    type: "object",
    properties: {
      questions: {
        type: "array",
        minItems: 1,
        maxItems: 4,
        description: "One to four related questions, asked together.",
        items: {
          type: "object",
          properties: {
            question: { type: "string", description: "The complete question, ending with a question mark." },
            header: { type: "string", description: 'A label of at most 12 characters shown above the question, such as "Auth" or "Database".' },
            options: {
              type: "array",
              minItems: 2,
              maxItems: 4,
              description: "Two to four distinct choices.",
              items: {
                type: "object",
                properties: {
                  label: { type: "string", description: "The choice, in one to five words." },
                  description: { type: "string", description: "What choosing it means, in one sentence." },
                },
                required: ["label"],
                additionalProperties: false,
              },
            },
            multi_select: { type: "boolean", description: "Let the user pick more than one option." },
          },
          required: ["question", "header", "options"],
          additionalProperties: false,
        },
      },
    },
    required: ["questions"],
    additionalProperties: false,
  },
  async run({ questions }, ctx) {
    if (!ctx.ask) throw new ToolError("Nobody can answer questions here. Decide yourself, and say what you assumed.");
    const asked: Question[] = questions.map((q) => ({
      question: q.question,
      header: q.header,
      options: q.options.map((o) => ({ label: o.label, ...(o.description ? { description: o.description } : {}) })),
      ...(q.multi_select ? { multiSelect: true } : {}),
    }));
    return formatAnswer(questions, await ctx.ask(asked));
  },
};

/** Told to the model at the start of a task nobody watches (no ask_user, no approvals). */
export const HEADLESS_NOTICE =
  "Nobody is watching this run: no one can answer a question or approve an action. Where you would ask, pick the most reasonable option, say which, and go on.";

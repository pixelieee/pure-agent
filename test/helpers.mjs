// A fake Anthropic client: replies come from a script, nothing leaves the machine.
export function fakeClient(script) {
  const requests = [];
  return {
    requests,
    messages: {
      async create(params) {
        requests.push(structuredClone(params));
        const step = script(requests.length, params);
        return { content: step.content, stop_reason: step.stop_reason ?? "end_turn" };
      },
    },
    beta: {
      messages: {
        stream(params, opts = {}) {
          requests.push(structuredClone(params));
          const step = script(requests.length, params);
          const msg = {
            id: "msg_" + requests.length,
            type: "message",
            role: "assistant",
            model: params.model,
            content: step.content,
            stop_reason: step.stop_reason ?? "end_turn",
            usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 50, cache_creation_input_tokens: 0 },
          };
          return {
            async *[Symbol.asyncIterator]() {
              await new Promise((resolve, reject) => {
                const t = setTimeout(resolve, step.delay ?? 0);
                opts.signal?.addEventListener("abort", () => (clearTimeout(t), reject(new Error("Request was aborted."))), { once: true });
              });
              for (const b of msg.content) if (b.type === "text") yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: b.text } };
            },
            finalMessage: async () => msg,
          };
        },
      },
    },
  };
}

export const toolUse = (id, name, input) => ({ type: "tool_use", id, name, input });
export const text = (t) => ({ type: "text", text: t });
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
              for (const b of msg.content)
                if (b.type === "text") yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: b.text } };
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

/**
 * A local HTTP server that stands in for a model API. `handler(req, n)` gets each request (method, url,
 * headers, parsed JSON body or FormData) and returns { status?, headers?, sse?: (object | string)[], body?, hang?, cut? }:
 * `sse` items are sent as `data:` events (strings as is, so "[DONE]" works), `hang` sends headers and then
 * nothing, `cut` sends the SSE items and then destroys the socket.
 */
export async function stubServer(handler) {
  const { createServer } = await import("node:http");
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const raw = Buffer.concat(chunks);
      const form = req.headers["content-type"]?.startsWith("multipart/");
      const body = form
        ? await new Response(raw, { headers: { "content-type": req.headers["content-type"] } }).formData()
        : raw.length
          ? JSON.parse(raw)
          : undefined;
      const r = { method: req.method, url: req.url, headers: req.headers, body };
      requests.push(r);
      const step = await handler(r, requests.length);
      if (step.sse) {
        res.writeHead(step.status ?? 200, { "content-type": "text/event-stream", ...step.headers });
        // Objects with a Responses-style `type` also get an `event:` line, as OpenAI sends them.
        for (const ev of step.sse)
          res.write(`${typeof ev?.type === "string" ? `event: ${ev.type}\n` : ""}data: ${typeof ev === "string" ? ev : JSON.stringify(ev)}\n\n`);
        if (step.cut) return setTimeout(() => res.socket.destroy(), 20);
        return res.end();
      }
      res.writeHead(step.status ?? 200, { "content-type": "application/json", ...step.headers });
      if (step.hang) return res.flushHeaders();
      res.end(typeof step.body === "string" ? step.body : JSON.stringify(step.body ?? {}));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close: () => (server.closeAllConnections(), new Promise((resolve) => server.close(resolve))),
  };
}

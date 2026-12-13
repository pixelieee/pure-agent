// A minimal MCP server over stdio, written against the wire format (2025 handshake), for the hub's tests.
// Tools: echo, big, images, fail, slow, crash, env, grow (adds "extra" and sends tools/list_changed).
import readline from "node:readline";

const tools = [
  { name: "echo", description: "Echo the text", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
  { name: "big", description: "A long output", inputSchema: { type: "object" } },
  { name: "images", description: "Five images", inputSchema: { type: "object" } },
  { name: "fail", description: "Always fails", inputSchema: { type: "object" } },
  { name: "slow", description: "Never answers", inputSchema: { type: "object" } },
  { name: "crash", description: "Exits mid-call", inputSchema: { type: "object" } },
  { name: "env", description: "Lists env names", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
  { name: "grow", description: "Adds a tool", inputSchema: { type: "object" } },
  { name: "dotted.name", description: "A name with a dot", inputSchema: { type: "object" } },
];

const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
const text = (t) => ({ content: [{ type: "text", text: t }] });

function call(name, args) {
  switch (name) {
    case "echo":
      return text(`echo: ${args.text}`);
    case "big":
      return text("x".repeat(25_000));
    case "images":
      return { content: Array.from({ length: 5 }, () => ({ type: "image", data: "AAAA", mimeType: "image/png" })) };
    case "fail":
      return { content: [{ type: "text", text: "it broke" }], isError: true };
    case "env":
      return text(Object.keys(process.env).sort().join(","));
    case "grow":
      tools.push({ name: "extra", description: "Added later", inputSchema: { type: "object" } });
      setTimeout(() => send({ method: "notifications/tools/list_changed" }), 10);
      return text("grown");
    case "dotted.name":
      return text("dotted");
    default:
      return undefined;
  }
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return; // notifications
  const { id, method, params } = msg;
  if (method === "initialize")
    return send({
      id,
      result: {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "fixture", version: "1.0.0" },
        instructions: "Fixture guidance.",
      },
    });
  if (method === "tools/list") return send({ id, result: { tools } });
  if (method === "ping") return send({ id, result: {} });
  if (method === "tools/call") {
    if (params.name === "slow") return;
    if (params.name === "crash") process.exit(3);
    const result = call(params.name, params.arguments ?? {});
    return result ? send({ id, result }) : send({ id, error: { code: -32602, message: `Unknown tool: ${params.name}` } });
  }
  send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
});

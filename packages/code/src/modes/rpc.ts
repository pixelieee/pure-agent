// `pure --rpc`: a long-lived stdio JSON-lines protocol for IDEs and harnesses.
//   In (one JSON object per line):
//     {"type":"prompt","content":"..."}   start a task (while busy: same as steer)
//     {"type":"steer","content":"..."}    add a message at the next turn boundary
//     {"type":"approve","id":"toolu_…","allow":true}
//     {"type":"interrupt"}  {"type":"reset"}
//   Out: {"type":"ready",...}, then envelopes {"seq","agent","time","event"}, and {"type":"error","message"}.
import readline from "node:readline/promises";
import { emit, type ModeContext } from "./context.js";
import { jsonOutput } from "./json.js";
import { runTask } from "./task.js";

export async function runRpc(ctx: ModeContext): Promise<never> {
  const { session } = ctx;
  /** Approval requests still waiting for an answer, and whether the client closed its input. */
  const pendingApprovals = new Set<string>();
  let inputClosed = false;
  ctx.approve = () => {
    if (!inputClosed) return "ask";
    // Nobody can approve any more: deny, and end the run instead of letting the model retry.
    ctx.current?.send({ type: "interrupt" });
    return false;
  };
  const json = jsonOutput();
  const out = {
    ...json,
    event: (env: Parameters<typeof json.event>[0]) => {
      json.event(env);
      if (env.event.type === "approval_request") pendingApprovals.add(env.event.id);
    },
  };

  emit({
    type: "ready",
    provider: session.providerName,
    model: session.model,
    cwd: session.agent.executor.cwd,
    tools: session.agent.tools.map((t) => t.name),
  });
  const lines = readline.createInterface({ input: process.stdin, terminal: false });
  let running: Promise<unknown> | null = null;
  for await (const line of lines) {
    if (!line.trim()) continue;
    let msg: { type?: unknown; content?: unknown; id?: unknown; allow?: unknown; reason?: unknown };
    try {
      msg = JSON.parse(line);
    } catch {
      emit({ type: "error", message: "invalid JSON" });
      continue;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      emit({ type: "error", message: "expected a JSON object" });
      continue;
    }
    const current = ctx.current;
    if (msg.type === "prompt" || msg.type === "steer") {
      if (typeof msg.content !== "string" || !msg.content.trim()) {
        emit({ type: "error", message: `${msg.type} needs a non-empty string "content"` });
        continue;
      }
      const content = msg.content;
      if (current) current.send({ type: "steer", content });
      else if (msg.type === "prompt") running = runTask(ctx, content, out).finally(() => (running = null));
      else emit({ type: "error", message: "nothing is running" });
    } else if (msg.type === "approve") {
      if (typeof msg.id !== "string") emit({ type: "error", message: 'approve needs a string "id"' });
      else if (!current) emit({ type: "error", message: "nothing is running" });
      // Build the input field by field: only a literal true approves.
      else {
        pendingApprovals.delete(msg.id);
        current.send({ type: "approve", id: msg.id, allow: msg.allow === true, ...(typeof msg.reason === "string" ? { reason: msg.reason } : {}) });
      }
    } else if (msg.type === "interrupt") {
      if (current) current.send({ type: "interrupt" });
      else emit({ type: "error", message: "nothing is running" });
    } else if (msg.type === "reset") {
      if (current) emit({ type: "error", message: "busy" });
      // A new conversation in a new saved session: SessionEnd runs, and the one before stays as it was.
      else await session.reset();
    } else {
      emit({ type: "error", message: `unknown type: ${String(msg.type)}` });
    }
  }
  // Input closed. Approvals can no longer come: deny the pending ones and any later ones, so the
  // run finishes on its own (work that needs no approval still completes) and the session is saved.
  inputClosed = true;
  for (const id of pendingApprovals) ctx.current?.send({ type: "approve", id, allow: false, reason: "The client closed its input." });
  pendingApprovals.clear();
  await running;
  await ctx.session.end("exit");
  process.exit(0);
}

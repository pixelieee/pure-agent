// `pure --rpc`: a long-lived stdio JSON-lines protocol for IDEs and harnesses.
//   In (one JSON object per line):
//     {"type":"prompt","content":"..."}   start a task (while busy: same as steer)
//     {"type":"steer","content":"..."}    add a message at the next turn boundary
//     {"type":"approve","id":"toolu_…","allow":true}   ("always":true remembers it; with a "req", the state is its reply)
//     {"type":"answer","id":"toolu_…","answers":[["Postgres"]]}   (no "answers": dismissed)
//     {"type":"interrupt"}
//     state, set, models, sessions, search, usage, open, rename, name, reset, providers, setup, check_provider, remove_provider, aside,
//     workers, open_worker, steer_worker, stop_worker, settings, save_settings, instructions, user_instructions,
//     save_user_instructions, memory, remember, forget, restore_memory, undo_memory, accept_memory, drop_memory, skills, enable_skill, hooks,
//     enable_hook, save_hook, remove_hook, approve_hooks, revoke_hooks, mcp, reload_mcp, save_mcp, remove_mcp, approve_mcp, revoke_mcp,
//     reconnect_mcp, agents, set_agent, save_agent, remove_agent, compact, transcribe, background_commands,
//     move_to_background, stop_background_command: requests with one reply each (rpc-requests.ts)
//   Any line may carry "req", a string or a number: its reply, or the error it causes, carries the same.
//   Out: {"type":"ready",...}, then envelopes {"seq","agent","time","event"}, replies, {"type":"mcp_state",...} for the MCP servers,
//   {"type":"aside_text","delta"} before the reply to an aside, {"type":"not_saved","message"} and {"type":"error","message"}.
import type { ContentBlock } from "@pure-agent/ai";
import type { Content } from "@pure-agent/core";
import { blocksOf } from "../common/blocks.js";
import { providerProblem } from "../session/no-provider.js";
import { emit, type ModeContext, needsSetup, noProvider } from "./context.js";
import { readAhead, readLines } from "../common/json-lines.js";
import { settlesSteer } from "../common/steers.js";
import { jsonOutput, reportNotSaved } from "./json.js";
import { LateMessages } from "./late-messages.js";
import { contentOf } from "./rpc-content.js";
import { reportMcp } from "./rpc-mcp-state.js";
import type { RpcMessage } from "./rpc-message.js";
import { requestOf, stateOf } from "./rpc-requests.js";
import { runAfter } from "./run-after.js";
import { runTask } from "./task.js";

const CLOSED = "The client closed its input.";
/** How long the replies that wait for the network may still take once the input is closed (and the session has ended). */
const LATE_REPLIES_MS = 3000;
/** How long the task's background commands may still take once the input is closed: as long as a call waits for its command. */
const LATE_COMMANDS_MS = 120_000;

/** `mcpWait`: how many ms after the start, or a reload, a task still waits for the MCP servers. The tools of a later one are announced to the model. */
export async function runRpc(ctx: ModeContext, mcpWait: number): Promise<never> {
  const { approvals, session } = ctx;
  /** Questions (ask_user) still waiting for an answer. */
  const pendingQuestions = new Set<string>();
  /** The client closed its input. */
  let inputClosed = false;
  /**
   * What was sent into the task and it has not taken yet, in order: the messages answered before the task gets them (see
   * late-messages.ts), which start a task of their own when this one ends without them, and undefined for any other.
   */
  let unread: (ContentBlock[] | undefined)[] = [];
  /** The client interrupted the running task: it takes no more messages. */
  let stopping = false;
  ctx.askUser = () => (inputClosed ? { dismissed: true, reason: CLOSED } : "client");
  ctx.approve = (call, tool, _signal, opts) => {
    const decision = approvals.gate(tool.permission, call, opts?.ask, opts?.from, opts?.asksInPlan);
    if (decision !== "ask" || !inputClosed) return decision;
    // Nobody can approve any more: deny, and end the run instead of letting the model retry.
    ctx.current?.send({ type: "interrupt" });
    return false;
  };
  ctx.commandChanged = (command) => emit({ type: "background_command", ...command });
  const json = jsonOutput();
  const out = {
    ...json,
    event: (env: Parameters<typeof json.event>[0]) => {
      const e = env.event;
      if (e.type === "approval_request") {
        const shown = approvals.shown(e);
        const always = approvals.always(shown);
        // One that is refused because its id is taken is not shown: the client's answer is for the other.
        if (!approvals.waits(e.id)) emit({ ...env, event: { ...shown, always: always?.text } }); // in place of what a worker says of its own
        approvals.ask(e);
        return;
      }
      json.event(env);
      if (settlesSteer(env)) unread.shift();
      if (e.type === "approval") approvals.drop(e.id);
      if (e.type === "question_request") pendingQuestions.add(e.id);
    },
  };

  const none = needsSetup(ctx);
  emit({
    type: "ready",
    provider: none ? null : session.providerName,
    model: none ? null : session.model,
    ...(none ? { needsSetup: true } : {}),
    problem: providerProblem(session),
    effort: session.effortUsed,
    session: session.id,
    cwd: session.agent.executor.cwd,
    tools: session.agent.tools.map((t) => t.name),
  });
  reportMcp(ctx);
  reportNotSaved(ctx);
  // The client is gone: stop the task and end the input, so the session is saved. Unhandled, the error would exit at once.
  process.stdout.on("error", () => {
    gone.abort();
    ctx.current?.send({ type: "interrupt" });
    process.stdin.destroy();
  });
  /** Aborted when the client no longer reads. */
  const gone = new AbortController();
  /** For a request that the loop below waits for, which a model endpoint could hold for ever: aborted also once the input is closed. */
  const overdue = new AbortController();
  const { lines, ended } = readAhead(readLines(process.stdin));
  void ended.then(() => setTimeout(() => overdue.abort(), LATE_REPLIES_MS));
  let running: Promise<void> | null = null;
  const begin = (task: Content): void => {
    stopping = false;
    const start = () => {
      const { hub, since } = ctx.mcp;
      const left = since + mcpWait - Date.now();
      const waits = left > 0 && hub.status().some((s) => s.state === "connecting");
      if (waits) session.withSkill(task); // one that is not there is said now, not after the wait
      const refused = (index: number, err: unknown) => {
        unread.splice(index, 1);
        emit({ type: "error", message: (err as Error).message });
      };
      return runAfter(waits ? hub.ready(left) : Promise.resolve(), () => session.stream(task), refused);
    };
    const mine = runTask(ctx, task, out, start).then((end) => {
      approvals.clear();
      if (running === mine) running = null;
      const rest = unread.flatMap((m) => (m ? [m] : []));
      unread = [];
      if (end.stop === "interrupted") late.drop();
      // One by one, as the instructions of a skill go with a message that begins with its name.
      else for (const m of rest) give(m);
    });
    running = mine;
  };
  /** Give a message to the task, or start one with it when the task has ended meanwhile. */
  const give = (message: ContentBlock[]): boolean => {
    if (stopping && running) return false;
    if (running) {
      // A task that is about to end may take no more: what is left unread then starts the next one.
      try {
        ctx.current?.send({ type: "steer", content: message });
      } catch {
        return false; // a skill that is gone since the request
      }
      unread.push(message);
      return true;
    }
    if (inputClosed) return false;
    begin(approvals.task(message));
    return true;
  };
  const late = new LateMessages(give);
  const awaited = AbortSignal.any([gone.signal, overdue.signal]);
  /** The requests whose reply waits for the network. */
  let slow: Promise<unknown> = Promise.resolve();
  for await (const line of lines) {
    if (!line.trim()) continue;
    let msg: RpcMessage;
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
    const { req } = msg;
    if (req !== undefined && typeof req !== "string" && typeof req !== "number") {
      emit({ type: "error", message: '"req" must be a string or a number' });
      continue;
    }
    const reply = (line: object) => emit(req === undefined ? line : { ...line, req });
    const error = (message: string) => reply({ type: "error", message });
    const request = requestOf(msg.type);
    if (request) {
      const answered = (async () => request.run(ctx, msg, late, request.slow ? gone.signal : awaited, reply))().then(
        (line) => line && reply(line),
        (err: Error) => error(err.message),
      );
      if (request.slow) slow = Promise.all([slow, answered]);
      else await answered;
      continue;
    }
    const current = ctx.current;
    if (msg.type === "prompt" || msg.type === "steer") {
      let content: Content;
      try {
        const { text, images } = contentOf(msg);
        content = images.length ? blocksOf(text, images) : text;
      } catch (err) {
        error((err as Error).message);
        continue;
      }
      // To a worker, its lead writes as well as the user.
      const by = ctx.opt.worker && (msg.by === "user" || msg.by === "lead") ? { by: msg.by } : {};
      if (current) {
        try {
          session.withSkill(content); // one that is not there is said now, also while the task waits to start
          current.send({ type: "steer", content, ...by });
          unread.push(undefined);
        } catch (err) {
          error((err as Error).message); // a skill that is not there
        }
      } else if (msg.type === "prompt" && needsSetup(ctx)) error(noProvider(ctx)!);
      else if (msg.type === "prompt") begin(approvals.task(content));
      else error("nothing is running");
    } else if (msg.type === "approve") {
      if (typeof msg.id !== "string") error('approve needs a string "id"');
      else if (!current) error("nothing is running");
      // Build the input field by field: only a literal true approves.
      else {
        const allow = msg.allow === true;
        const always = allow && msg.always === true;
        const answer = { allow, always, ...(typeof msg.reason === "string" ? { reason: msg.reason } : {}) };
        // A worker's lead has put the reason in words, and may have refused the call itself.
        if (ctx.opt.worker) approvals.reply(msg.id, answer);
        else approvals.answer(msg.id, answer);
        if (always && req !== undefined) reply(stateOf(ctx)); // the mode may have changed: "always" for an edit is accept-edits
      }
    } else if (msg.type === "answer") {
      if (typeof msg.id !== "string") error('answer needs a string "id"');
      else if (!current) error("nothing is running");
      // The core checks the answers' shape: anything but one list of strings per question is a dismissal.
      else {
        pendingQuestions.delete(msg.id);
        current.send({
          type: "answer",
          id: msg.id,
          ...(msg.answers !== undefined ? { answers: msg.answers as string[][] } : {}),
          ...(typeof msg.reason === "string" ? { reason: msg.reason } : {}),
        });
      }
    } else if (msg.type === "interrupt") {
      late.drop();
      if (current) {
        stopping = true;
        current.send({ type: "interrupt", keep: msg.keep === true });
      } else error("nothing is running");
    } else {
      error(`unknown type: ${String(msg.type)}`);
    }
  }
  // Input closed. Approvals can no longer come: deny the pending ones and any later ones, so the
  // run finishes on its own (work that needs no approval still completes) and the session is saved.
  inputClosed = true;
  // A swarm's worker works for its lead: with the lead gone, or done with it, it stops.
  if (ctx.opt.worker) ctx.current?.send({ type: "interrupt" });
  approvals.denyAll(CLOSED);
  for (const id of pendingQuestions) ctx.current?.send({ type: "answer", id, reason: CLOSED });
  pendingQuestions.clear();
  session.commands?.endWithin(LATE_COMMANDS_MS);
  await running;
  await ctx.session.end("exit");
  // A one-shot client (`echo ... | pure --rpc`) still reads; a model endpoint that never answers must not hold the exit.
  await Promise.race([slow, new Promise((done) => setTimeout(done, LATE_REPLIES_MS))]);
  process.exit(0);
}

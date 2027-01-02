// OpenAI Chat Completions over fetch: for OpenAI-compatible hosts (DeepSeek, Kimi, GLM, Qwen,
// Gemini, vLLM, Ollama, ...). Thinking arrives as `reasoning_content` (or `reasoning`) and goes back the same way.
import { createHash } from "node:crypto";
import type { ModelInfo, ModelRequest, Provider, Recording, SampleContext } from "../provider.js";
import type { ImageBlock, ModelMessage } from "../types.js";
import { familyOf } from "../models/index.js";
import { wellFormed } from "../well-formed.js";
import {
  comingCall,
  imageLead,
  ownState,
  resultImages,
  resultTextWithImages,
  toMessage,
  turnStart,
  writing,
  written,
  type ComingCall,
  type Draft,
} from "./common.js";
import { isContextOverflow, ProviderError } from "./errors.js";
import { events, hostOf, json, promptCacheKey, send, streamError, warm, type HttpOptions } from "./http.js";
import { modelList } from "./model-list.js";
import { transcribe } from "./transcribe.js";

/** A model as `GET /models` lists it; providers add fields beyond OpenAI's `id`. */
interface ListedModel {
  id: unknown;
  name?: unknown;
  context_window?: number;
  context_length?: number;
  max_output_tokens?: number;
  effort?: { supported_levels?: unknown[] };
}

export interface ChatProviderOptions extends Omit<HttpOptions, "provider"> {
  /** Name shown in errors and status. Default "openai-compatible". */
  name?: string;
  /**
   * Send the effort as `reasoning_effort`. Default true. When a host rejects it (a 400 about the field or the level), the
   * request goes again without it, and that level is left out for that model from then on.
   */
  reasoningEffort?: boolean;
}

type ChatMessage = Record<string, unknown> & { role: string };
interface Chunk {
  id?: string;
  model?: string;
  choices?: {
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string }; extra_content?: unknown }[];
    };
    finish_reason?: string | null;
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } | null;
  /** Some hosts report a failure mid-stream as a chunk of its own. */
  error?: { message?: string; code?: string | number; type?: string } | string;
}

const PROTOCOL = "chat";

/** Google's Gemini API lists its models as `models/<id>`, and its Chat Completions endpoint takes the plain id. */
const GEMINI_HOST = "generativelanguage.googleapis.com";
const plainId = (http: HttpOptions, id: string): string => (hostOf(http) === GEMINI_HOST ? id.replace(/^models\//, "") : id);

/** A call's `extra_content` is kept up to this many characters of JSON; Gemini's signatures are a few hundred to some thousands. */
const MAX_EXTRA = 256 * 1024;
/** And up to this many levels of lists and objects in one another. */
const MAX_LEVELS = 32;

const deeper = (value: unknown, levels: number): boolean =>
  typeof value === "object" && value !== null && (levels === 0 || Object.values(value).some((v) => deeper(v, levels - 1)));

/**
 * A call's `extra_content` as state for the log. Gemini puts a thought signature there and refuses the next request when it
 * does not come back unchanged. What is in it is the host's matter, so all of it is kept, for `host` (see hostMark) only:
 * another one may refuse the field.
 */
function extraState(extra: unknown, host: string): string | undefined {
  if (!extra || typeof extra !== "object" || deeper(extra, MAX_LEVELS)) return undefined;
  const state = JSON.stringify(extra);
  return state.length <= MAX_EXTRA ? `${host}:${state}` : undefined;
}

/** A host in the log: enough to know it again, and not its name, which may be private. */
function hostMark(baseURL: string): string {
  const host = URL.canParse(baseURL) ? new URL(baseURL).host : baseURL;
  return createHash("sha256").update(host).digest("hex").slice(0, 12);
}

/**
 * Whether a refusal is about the effort: it has the field's name, or in Gemini's words the level or the budget it stands for.
 * Those words with `max_tokens` are about that instead.
 */
const refusesEffort = (said: string): boolean =>
  /reasoning_effort/i.test(said) || (/thinking[ _](?:level|budget)/i.test(said) && !/max_(?:\w+_)?tokens/i.test(said));
/** Whether a refusal is about thinking that was sent back. Some hosts ask for what is missing: less of it would not help. */
const refusesThinking = (said: string): boolean => /reasoning_content/.test(said) && !/passed back|missing|required/i.test(said);

/** What goes back to the host beside text and calls. */
export interface SentBack {
  /** The model's thinking: all of it, or only that of the current turn. Default "all". */
  thinking?: "all" | "turn";
  /** Calls go back with the `extra_content` that they got from this host (see hostMark); without a host, none does. */
  host?: string;
}

/**
 * pure's conversation as Chat Completions messages. The model's thinking goes back with every message, so that a request
 * starts with the one before it and the host's prompt cache holds.
 */
export function toChatMessages(req: ModelRequest, { thinking = "all", host }: SentBack = {}): ChatMessage[] {
  const out: ChatMessage[] = [{ role: "system", content: req.system }];
  const start = thinking === "all" ? -1 : turnStart(req.messages);
  req.messages.forEach((m, i) => {
    if (typeof m.content === "string") return void out.push({ role: m.role, content: m.content });
    if (!Array.isArray(m.content)) return;
    if (m.role === "user") {
      const parts: unknown[] = [];
      const image = (b: ImageBlock) =>
        b.source.type === "base64" && parts.push({ type: "image_url", image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` } });
      for (const b of m.content) {
        if (b.type === "tool_result") {
          // Tool messages carry text only: a result's images follow in the user message after the tool messages.
          out.push({ role: "tool", tool_call_id: b.tool_use_id, content: resultTextWithImages(b.content) });
          const images = resultImages(b.content);
          if (images.length) parts.push({ type: "text", text: imageLead(b.tool_use_id) });
          images.forEach(image);
        } else if (b.type === "text") parts.push({ type: "text", text: b.text });
        else if (b.type === "image") image(b);
      }
      if (parts.length)
        out.push({
          role: "user",
          content: parts.every((p) => (p as { type: string }).type === "text") ? parts.map((p) => (p as { text: string }).text).join("\n") : parts,
        });
      return;
    }
    let text = "";
    let reasoning = "";
    const calls: unknown[] = [];
    for (const b of m.content) {
      if (b.type === "text") text += b.text;
      else if (b.type === "thinking" && i > start && ownState(b, PROTOCOL) !== undefined) reasoning += b.thinking;
      else if (b.type === "tool_use") {
        const state = host ? ownState(b, PROTOCOL) : undefined;
        calls.push({
          id: b.id,
          type: "function",
          function: { name: b.name, arguments: JSON.stringify(wellFormed(b.input ?? {})) },
          ...(state?.startsWith(`${host}:`) ? { extra_content: JSON.parse(state.slice(state.indexOf(":") + 1)) } : {}),
        });
      }
    }
    out.push({
      role: "assistant",
      content: text || (calls.length ? null : ""),
      ...(reasoning ? { reasoning_content: reasoning } : {}),
      ...(calls.length ? { tool_calls: calls } : {}),
    });
  });
  return out;
}

type Optional = SentBack & { effort?: ModelRequest["effort"] };

/** Whether a call in a request has `extra_content`. */
const hasExtra = (body: { messages: ChatMessage[] }): boolean =>
  body.messages.some((m) => (m.tool_calls as { extra_content?: unknown }[] | undefined)?.some((call) => call.extra_content));

export class ChatProvider implements Provider {
  readonly name: string;
  private readonly http: HttpOptions;
  private readonly effort: boolean;
  /** What was refused, each with its model: levels of `reasoning_effort`, and fields by name. Behind a relay, models differ. */
  private readonly refused = new Set<string>();
  private readonly host: string;

  constructor(options: ChatProviderOptions) {
    this.name = options.name ?? "openai-compatible";
    this.http = { ...options, provider: this.name };
    this.effort = options.reasoningEffort !== false;
    this.host = hostMark(options.baseURL);
  }

  body(req: ModelRequest, optional = this.optional(req)) {
    return {
      model: plainId(this.http, req.model),
      messages: toChatMessages(req, optional),
      ...(req.tools.length
        ? {
            tools: req.tools.map((t) => ({
              type: "function",
              function: { name: t.name, description: t.description, parameters: { ...t.inputSchema, type: "object" } },
            })),
            ...(req.toolChoice === "none" ? { tool_choice: "none" } : {}),
          }
        : {}),
      max_tokens: req.maxTokens,
      ...(optional.effort ? { reasoning_effort: optional.effort } : {}),
      ...promptCacheKey(this.http, req.cacheKey),
      stream: true,
      stream_options: { include_usage: true },
    };
  }

  /**
   * Send the request; one that is refused for a field that can go is sent again without it. A refusal that names none may be
   * about `extra_content` too: then it is tried once without that, and the model gets no more of it if that is taken, until
   * a refusal says that the signature in it is missing.
   */
  private async ask(req: ModelRequest, ctx: SampleContext): Promise<Response> {
    let unnamed: ProviderError | undefined;
    let missed = false;
    for (;;) {
      const sent = this.optional(req);
      if (unnamed) sent.host = undefined;
      const body = this.body(req, sent);
      if (!hasExtra(body)) sent.host = undefined;
      try {
        const res = await send(this.http, "/chat/completions", { body }, ctx);
        if (unnamed) this.refused.add(`${req.model} extra_content`);
        return res;
      } catch (err) {
        if (!(err instanceof ProviderError && (err.status === 400 || err.status === 422))) throw err;
        if (isContextOverflow(err)) throw err; // the agent compacts then
        if (this.leaveOut(req, sent, err.message)) continue;
        if (!missed && /thought_signature/.test(err.message) && this.refused.delete(`${req.model} extra_content`)) {
          missed = true;
          continue;
        }
        if (unnamed || !sent.host) throw unnamed ?? err;
        unnamed = err;
      }
    }
  }

  /** The optional fields of a request: all, less what was refused. */
  private optional({ model, effort }: ModelRequest): Optional {
    const taken = (field: string) => !this.refused.has(`${model} ${field}`);
    return {
      effort: this.effort && taken(effort) ? effort : undefined,
      host: taken("extra_content") ? this.host : undefined,
      thinking: taken("reasoning_content") ? "all" : "turn",
    };
  }

  /**
   * Stop sending the field that a refusal is about. False when the request, which had these, has none that can go. (Another
   * one may have learnt the same meanwhile: this one is sent again all the same.)
   */
  private leaveOut({ model }: ModelRequest, sent: Optional, refusal: string): boolean {
    // `extra_content` first: a host that lists the fields it takes names the others too.
    const field =
      sent.host && /extra_content/.test(refusal)
        ? "extra_content"
        : sent.effort && refusesEffort(refusal)
          ? sent.effort
          : sent.thinking === "all" && refusesThinking(refusal)
            ? "reasoning_content"
            : undefined;
    if (field) this.refused.add(`${model} ${field}`);
    return field !== undefined;
  }

  async sample(req: ModelRequest, ctx: SampleContext): Promise<ModelMessage> {
    const res = await this.ask(req, ctx);
    const d: Draft = { model: req.model, thinking: "", text: "", calls: [], stop: "end_turn", usage: { input: 0, output: 0, cached: 0 } };
    // Calls by index, and by id within an index: some hosts start every call at index 0, each with its own id.
    const calls: { index: number; id?: string; call: ComingCall }[] = [];
    const open = new Map<number, (typeof calls)[number]>();
    // Hosts end differently: some never send [DONE], some send it without a finish_reason. Either one will do.
    let finished = false;
    for await (const ev of events(this.http, res, ctx.signal, (done) => done || finished)) {
      const chunk = json<Chunk>(this.http, ev.data);
      if (chunk.error) throw streamError(this.http, res, typeof chunk.error === "string" ? { message: chunk.error } : chunk.error);
      d.id ??= chunk.id;
      if (chunk.model) d.model = chunk.model;
      // Some hosts send usage twice (on the last choice and on a final empty chunk): the last one counts.
      if (chunk.usage)
        d.usage = {
          input: chunk.usage.prompt_tokens ?? 0,
          output: chunk.usage.completion_tokens ?? 0,
          cached: chunk.usage.prompt_tokens_details?.cached_tokens ?? 0,
        };
      const choice = chunk.choices?.[0];
      const delta = choice?.delta;
      const thought = delta?.reasoning_content ?? delta?.reasoning;
      if (thought) {
        d.thinking += thought;
        if (req.showThinking) ctx.emit({ type: "thinking", delta: thought });
      }
      if (delta?.content) {
        d.text += delta.content;
        ctx.emit({ type: "text", delta: delta.content });
      }
      for (const tc of delta?.tool_calls ?? []) {
        const n = tc.index ?? 0;
        let entry = open.get(n);
        if (!entry || (tc.id && entry.id && tc.id !== entry.id)) {
          // Calls come one after the other: with the next one, the last one is written.
          for (const e of written(calls.at(-1)?.call)) ctx.emit(e);
          entry = { index: n, id: tc.id, call: comingCall(calls.length) };
          open.set(n, entry);
          calls.push(entry);
        } else entry.id ??= tc.id;
        const call = entry.call;
        if (tc.function?.name) call.name += tc.function.name;
        for (const e of writing(call, tc.function?.arguments)) ctx.emit(e);
        call.state ??= extraState(tc.extra_content, this.host);
      }
      if (choice?.finish_reason) finished = true;
      if (choice?.finish_reason === "length") d.stop = "max_tokens";
      else if (choice?.finish_reason === "content_filter") d.stop = "refusal";
    }
    d.calls = calls.sort((a, b) => a.index - b.index).map((e) => e.call); // stable: same index keeps arrival order
    return toMessage(PROTOCOL, d, req.messages, req.turn);
  }

  warm(): Promise<void> {
    return warm(this.http);
  }

  transcribe(recording: Recording, signal: AbortSignal): Promise<string> {
    return transcribe(this.http, recording, signal);
  }

  async listModels(signal: AbortSignal = new AbortController().signal): Promise<ModelInfo[]> {
    const body = await modelList<{ data?: ListedModel[] }>(this.http, signal);
    return (body.data ?? []).map((m) => ({
      id: plainId(this.http, String(m.id)),
      provider: this.name,
      family: familyOf(String(m.id)),
      ...(typeof m.name === "string" ? { name: m.name } : {}),
      ...(m.context_window || m.context_length ? { contextWindow: Number(m.context_window ?? m.context_length) } : {}),
      ...(m.max_output_tokens ? { maxOutputTokens: Number(m.max_output_tokens) } : {}),
      ...(Array.isArray(m.effort?.supported_levels) ? { efforts: m.effort.supported_levels.map(String) } : {}),
    }));
  }
}

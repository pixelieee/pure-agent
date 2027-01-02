// The OpenAI Responses API over fetch, stateless (store: false): every turn sends the whole conversation,
// with the model's encrypted reasoning passed back so it keeps its train of thought across tool calls.
import type { ModelInfo, ModelRequest, Provider, Recording, SampleContext } from "../provider.js";
import { EFFORT_LEVELS, fitEffort, type Effort, type ImageBlock, type ModelMessage } from "../types.js";
import { contextWindowOf, effortsOf, familyOf, reasoningModel } from "../models/index.js";
import { wellFormed } from "../well-formed.js";
import {
  comingCall,
  imageLead,
  ownState,
  resultImages,
  resultTextWithImages,
  toMessage,
  writing,
  written,
  type ComingCall,
  type Draft,
} from "./common.js";
import { ProviderError } from "./errors.js";
import { events, json, promptCacheKey, send, streamError, warm, type HttpOptions } from "./http.js";
import { modelList } from "./model-list.js";
import { transcribe } from "./transcribe.js";

export interface ResponsesProviderOptions extends Omit<HttpOptions, "provider" | "baseURL"> {
  /** Default "openai". */
  name?: string;
  /** Default https://api.openai.com/v1. */
  baseURL?: string;
}

const PROTOCOL = "responses";

/** pure's conversation as Responses input items. */
export function toResponsesInput(req: ModelRequest, reasoning = true): unknown[] {
  const out: unknown[] = [];
  for (const m of req.messages) {
    if (typeof m.content === "string") {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    if (!Array.isArray(m.content)) continue;
    if (m.role === "user") {
      const parts: unknown[] = [];
      const image = (b: ImageBlock) =>
        b.source.type === "base64" && parts.push({ type: "input_image", image_url: `data:${b.source.media_type};base64,${b.source.data}` });
      for (const b of m.content) {
        if (b.type === "tool_result") {
          // Text output works on every Responses host; a result's images follow in the user message after it.
          out.push({ type: "function_call_output", call_id: b.tool_use_id, output: resultTextWithImages(b.content) });
          const images = resultImages(b.content);
          if (images.length) parts.push({ type: "input_text", text: imageLead(b.tool_use_id) });
          images.forEach(image);
        } else if (b.type === "text") parts.push({ type: "input_text", text: b.text });
        else if (b.type === "image") image(b);
      }
      if (parts.length) out.push({ role: "user", content: parts });
      continue;
    }
    for (const b of m.content) {
      if (b.type === "text" && b.text) out.push({ role: "assistant", content: b.text });
      else if (b.type === "tool_use")
        out.push({ type: "function_call", call_id: b.id, name: b.name, arguments: JSON.stringify(wellFormed(b.input ?? {})) });
      else if (b.type === "thinking") {
        const state = ownState(b, PROTOCOL);
        if (!state || !reasoning) continue; // another API's thinking, none to send back, or a model that doesn't reason
        const summary = b.thinking ? [{ type: "summary_text", text: b.thinking }] : [];
        for (const enc of JSON.parse(state) as string[]) out.push({ type: "reasoning", summary, encrypted_content: enc });
      }
    }
  }
  return out;
}

const SUPPORTED_VALUES = /supported values(?:\s+are)?\s*:?\s*(['"][a-z]+['"](?:(?:\s*,\s*(?:(?:and|or)\s+)?|\s+(?:and|or)\s+)['"][a-z]+['"])*)/i;

/** Effort levels listed immediately after "supported values" in a 400's message, in standard order. */
function supportedEfforts(message: string): Effort[] {
  const list = SUPPORTED_VALUES.exec(message)?.[1] ?? "";
  return EFFORT_LEVELS.filter((e) => new RegExp(`['"]${e}['"]`).test(list));
}

interface Item {
  type: string;
  name?: string;
  arguments?: string;
  encrypted_content?: string;
  summary?: { text?: string }[];
}
interface Event {
  type: string;
  output_index?: number;
  delta?: string;
  item?: Item;
  message?: string;
  code?: string;
  /** Some hosts put the message and code of an `error` event in here, as in the body of an HTTP error. */
  error?: string | { message?: string; code?: string; type?: string } | null;
  response?: {
    id?: string;
    model?: string;
    status?: string;
    error?: { message?: string; code?: string; type?: string } | null;
    incomplete_details?: { reason?: string } | null;
    usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } };
  };
}

export class ResponsesProvider implements Provider {
  readonly name: string;
  private readonly http: HttpOptions;
  /** Effort levels a model accepts, per model, after the API listed them in a 400. */
  private readonly effortsFor = new Map<string, Effort[]>();
  /** Models the API turned away a reasoning setting for. */
  private readonly plain = new Set<string>();

  constructor(options: ResponsesProviderOptions = {}) {
    this.name = options.name ?? "openai";
    this.http = { ...options, baseURL: options.baseURL ?? "https://api.openai.com/v1", provider: this.name };
  }

  body(req: ModelRequest) {
    return {
      model: req.model,
      instructions: req.system,
      input: toResponsesInput(req, this.reasons(req.model)),
      ...(req.tools.length
        ? {
            tools: req.tools.map((t) => ({
              type: "function",
              name: t.name,
              description: t.description,
              parameters: { ...t.inputSchema, type: "object" },
              strict: false,
            })),
            ...(req.toolChoice === "none" ? { tool_choice: "none" as const } : {}),
          }
        : {}),
      max_output_tokens: req.maxTokens,
      ...(this.reasons(req.model)
        ? {
            reasoning: { effort: this.effort(req), ...(req.showThinking ? { summary: "auto" } : {}) },
            include: ["reasoning.encrypted_content"],
          }
        : {}),
      ...promptCacheKey(this.http, req.cacheKey),
      store: false,
      stream: true,
    };
  }

  /** The effort to send: fitted to the levels the API listed for this model, else its family's levels. */
  private effort(req: ModelRequest): Effort {
    return fitEffort(req.effort, this.effortsFor.get(req.model) ?? effortsOf(req.model));
  }

  /** Whether to send a reasoning setting: not to the GPT-4 generation, nor to a model that refused one. */
  private reasons(model: string): boolean {
    return reasoningModel(model) && !this.plain.has(model);
  }

  async sample(req: ModelRequest, ctx: SampleContext): Promise<ModelMessage> {
    const body = this.body(req);
    const sent = body.reasoning?.effort;
    let res: Response;
    try {
      res = await send(this.http, "/responses", { body }, ctx);
    } catch (err) {
      // A model that doesn't reason refuses the setting: ask once more without it, and remember.
      if (err instanceof ProviderError && err.status === 400 && /Unsupported parameter: 'reasoning/.test(err.message) && !this.plain.has(req.model)) {
        this.plain.add(req.model);
        ctx.emit({ type: "retry", reason: `retrying without reasoning: ${req.model} doesn't take it` });
        return this.sample(req, ctx);
      }
      // A model that doesn't take this effort level says which it does: fit requests to those levels from now on.
      const rejected = sent !== undefined && err instanceof ProviderError && err.status === 400 && err.message.includes(`'${sent}' is not supported`);
      const levels = rejected ? (this.effortsFor.get(req.model) ?? supportedEfforts(err.message)) : [];
      const effort = levels.length ? fitEffort(req.effort, levels) : undefined;
      if (!effort || effort === sent) throw err;
      if (!this.effortsFor.has(req.model)) this.effortsFor.set(req.model, levels);
      ctx.emit({ type: "retry", reason: `retrying with effort ${effort}: ${req.model} doesn't take ${sent}` });
      res = await send(this.http, "/responses", { body: this.body(req) }, ctx);
    }
    const d: Draft = { model: req.model, thinking: "", text: "", calls: [], stop: "end_turn", usage: { input: 0, output: 0, cached: 0 } };
    const calls = new Map<number, ComingCall>();
    /** The call that has just ended; told of when another item begins. */
    let ended: ComingCall | undefined;
    const reasoning: string[] = [];
    // Only response.completed or response.incomplete says the response is over; [DONE] alone does not.
    let finished = false;
    for await (const ev of events(this.http, res, ctx.signal, () => finished)) {
      const e = json<Event>(this.http, ev.data);
      switch (e.type) {
        case "response.output_text.delta":
        case "response.refusal.delta":
          if (e.type === "response.refusal.delta") d.stop = "refusal";
          if (!e.delta) break;
          d.text += e.delta;
          ctx.emit({ type: "text", delta: e.delta });
          break;
        case "response.reasoning_summary_text.delta":
        case "response.reasoning_text.delta":
          if (!e.delta) break;
          d.thinking += e.delta;
          if (req.showThinking) ctx.emit({ type: "thinking", delta: e.delta });
          break;
        case "response.reasoning_summary_part.done":
          d.thinking += "\n\n";
          if (req.showThinking) ctx.emit({ type: "thinking", delta: "\n\n" });
          break;
        case "response.output_item.added":
          for (const w of written(ended)) ctx.emit(w);
          ended = undefined;
          if (e.item?.type === "message" && d.text) d.text += "\n\n";
          if (e.item?.type === "function_call") calls.set(e.output_index ?? calls.size, comingCall(calls.size, e.item.name));
          // The model started reasoning. Its summary may follow, or never come (short reasoning often has none):
          // an empty delta tells the UI it is thinking, not still waiting.
          if (e.item?.type === "reasoning" && req.showThinking) ctx.emit({ type: "thinking", delta: "" });
          break;
        case "response.function_call_arguments.delta": {
          const call = calls.get(e.output_index!);
          if (!call) break;
          for (const w of writing(call, e.delta)) ctx.emit(w);
          break;
        }
        case "response.output_item.done":
          if (e.item?.type === "function_call") {
            const at = e.output_index ?? calls.size;
            const call = calls.get(at) ?? comingCall(calls.size);
            call.name = e.item.name ?? "";
            const whole = e.item.arguments ?? "";
            // Some hosts send the arguments only here, or their end: what was not told of yet is told of now.
            if (whole.startsWith(call.args)) for (const w of writing(call, whole.slice(call.args.length))) ctx.emit(w);
            call.args = whole;
            calls.set(at, call);
            ended = call;
          } else if (e.item?.type === "reasoning" && e.item.encrypted_content) reasoning.push(e.item.encrypted_content);
          break;
        case "response.completed":
        case "response.incomplete": {
          finished = true;
          const r = e.response ?? {};
          d.id = r.id;
          if (r.model) d.model = r.model;
          const u = r.usage ?? {};
          d.usage = { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cached: u.input_tokens_details?.cached_tokens ?? 0 };
          const why = r.incomplete_details?.reason;
          if (why === "max_output_tokens") d.stop = "max_tokens";
          else if (why === "content_filter") d.stop = "refusal";
          break;
        }
        case "response.failed":
        case "error": {
          const nested = typeof e.error === "string" ? { message: e.error, code: e.code } : e.error;
          // The `type` of the event itself is only "error".
          const err = e.response?.error ?? (nested?.message ? nested : { message: e.message, code: e.code });
          throw streamError(this.http, res, { ...err, message: err.message ?? "the response failed" });
        }
      }
    }
    d.thinking = d.thinking.trim();
    if (reasoning.length) d.thinkingState = JSON.stringify(reasoning);
    d.calls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, c]) => c);
    return toMessage(PROTOCOL, d, req.messages, req.turn);
  }

  warm(): Promise<void> {
    return warm(this.http);
  }

  transcribe(recording: Recording, signal: AbortSignal): Promise<string> {
    return transcribe(this.http, recording, signal);
  }

  /** Models from /models, newest first. Only the built-in OpenAI provider filters for text models. */
  async listModels(signal: AbortSignal = new AbortController().signal): Promise<ModelInfo[]> {
    const body = await modelList<{ data?: { id: string; created?: number }[] }>(this.http, signal);
    const other = /audio|realtime|transcribe|tts|image|embedding|moderation|whisper|dall-e|davinci|babbage|search|sora|healthcare|live/;
    const openai = this.name === "openai";
    return (body.data ?? [])
      .filter((m) => m && typeof m.id === "string" && m.id.length > 0 && (!openai || (/^(gpt-|o\d|chatgpt|codex)/.test(m.id) && !other.test(m.id))))
      .sort((a, b) => (b.created ?? 0) - (a.created ?? 0))
      .map((m) => {
        const contextWindow = contextWindowOf(m.id);
        const efforts = this.plain.has(m.id) ? undefined : effortsOf(m.id);
        return {
          id: m.id,
          provider: this.name,
          family: /^(gpt-\d+(\.\d+)?|o\d+)/.exec(m.id)?.[0] ?? familyOf(m.id),
          ...(openai || this.plain.has(m.id) ? { reasoning: this.reasons(m.id) } : {}),
          ...(contextWindow ? { contextWindow } : {}),
          ...(efforts?.length ? { efforts } : {}),
          ...(m.created ? { created: m.created } : {}),
        };
      });
  }
}

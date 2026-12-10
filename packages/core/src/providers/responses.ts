// The OpenAI Responses API over fetch, stateless (store: false): every turn sends the whole conversation,
// with the model's encrypted reasoning passed back so it keeps its train of thought across tool calls.
import type { ModelInfo, ModelRequest, Provider, SampleContext } from "../provider.js";
import { EFFORT_LEVELS, fitEffort, type Effort, type ModelMessage } from "../types.js";
import { ownThinking, resultText, toMessage, type Draft } from "./common.js";
import { events, json, ProviderError, send, warm, type HttpOptions } from "./http.js";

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
      for (const b of m.content) {
        if (b.type === "tool_result") out.push({ type: "function_call_output", call_id: b.tool_use_id, output: resultText(b.content) });
        else if (b.type === "text") parts.push({ type: "input_text", text: b.text });
        else if (b.type === "image" && b.source.type === "base64") parts.push({ type: "input_image", image_url: `data:${b.source.media_type};base64,${b.source.data}` });
      }
      if (parts.length) out.push({ role: "user", content: parts });
      continue;
    }
    for (const b of m.content) {
      if (b.type === "text" && b.text) out.push({ role: "assistant", content: b.text });
      else if (b.type === "tool_use") out.push({ type: "function_call", call_id: b.id, name: b.name, arguments: JSON.stringify(b.input ?? {}) });
      else if (b.type === "thinking") {
        const state = ownThinking(b, PROTOCOL);
        if (!state || !reasoning) continue; // another API's thinking, none to send back, or a model that doesn't reason
        const summary = b.thinking ? [{ type: "summary_text", text: b.thinking }] : [];
        for (const enc of JSON.parse(state) as string[]) out.push({ type: "reasoning", summary, encrypted_content: enc });
      }
    }
  }
  return out;
}

/** The supported effort nearest to `want` (the highest below it, else the lowest above), from a 400's message. */
function nearestEffort(message: string, want: Effort): Effort | undefined {
  const listed = EFFORT_LEVELS.filter((e) => new RegExp(`'${e}'`).test(message.split(/supported values/i)[1] ?? ""));
  return listed.length ? fitEffort(want, listed) : undefined;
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
  response?: {
    id?: string;
    model?: string;
    status?: string;
    error?: { message?: string; code?: string } | null;
    incomplete_details?: { reason?: string } | null;
    usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } };
  };
}

/** The GPT-4 generation (gpt-4, gpt-4o, gpt-4.1, chatgpt-4o) and GPT-3.5 don't reason; o-series and gpt-5 on do. */
export const reasoningModel = (id: string) => !/^(gpt-4|gpt-3\.5|chatgpt-4)/.test(id);

/**
 * Input limits by model family, which /models does not report: what the API answered for an
 * over-long request (December 2026). The first match wins.
 */
const CONTEXT: [RegExp, number][] = [
  [/^gpt-(6|5\.[5-9])/, 922_000],
  [/^gpt-5\.4-(mini|nano)/, 272_000],
  [/^gpt-5\.4/, 922_000],
  [/^gpt-5/, 272_000],
  [/^gpt-4\.1/, 1_047_576],
  [/^(gpt-4o|chatgpt-4o)/, 128_000],
  [/^o[34]/, 200_000],
];
/** Tokens of input an OpenAI model accepts, from its family; undefined when unknown. */
export const contextWindowOf = (id: string): number | undefined => CONTEXT.find(([re]) => re.test(id))?.[1];

/**
 * Reasoning efforts by model family, which /models does not report either: the levels the API took
 * in one request per level (December 2026). `none` is left out; pure has no such level.
 */
const EFFORTS: [RegExp, Effort[]][] = [
  [/^gpt-5-pro/, ["high"]],
  [/^gpt-5\.\d+-pro/, ["medium", "high", "xhigh"]],
  [/^gpt-(6|5\.[6-9])/, ["low", "medium", "high", "xhigh", "max"]],
  [/^gpt-5\.[2-5]/, ["low", "medium", "high", "xhigh"]],
  [/^gpt-5\.1/, ["low", "medium", "high"]],
  [/^gpt-5/, ["minimal", "low", "medium", "high"]],
  [/^o\d/, ["low", "medium", "high"]],
];
/** Reasoning efforts an OpenAI model takes, from its family: none for a model that doesn't reason, undefined when unknown. */
export const effortsOf = (id: string): Effort[] | undefined => (reasoningModel(id) ? EFFORTS.find(([re]) => re.test(id))?.[1] : []);

export class ResponsesProvider implements Provider {
  readonly name: string;
  private readonly http: HttpOptions;
  /** Effort to use instead, per model, after the API listed what a model supports. */
  private readonly effortFor = new Map<string, Effort>();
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
        ? { tools: req.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: { ...t.inputSchema, type: "object" }, strict: false })) }
        : {}),
      max_output_tokens: req.maxTokens,
      ...(this.reasons(req.model)
        ? {
            reasoning: { effort: this.effort(req), ...(req.showThinking ? { summary: "auto" } : {}) },
            include: ["reasoning.encrypted_content"],
          }
        : {}),
      store: false,
      stream: true,
    };
  }

  /** The effort to send: the one the API asked for after a refusal, else the chosen one fitted to the family's levels. */
  private effort(req: ModelRequest): Effort {
    return this.effortFor.get(req.model) ?? fitEffort(req.effort, effortsOf(req.model));
  }

  /** Whether to send a reasoning setting: not to the GPT-4 generation, nor to a model that refused one. */
  private reasons(model: string): boolean {
    return reasoningModel(model) && !this.plain.has(model);
  }

  async sample(req: ModelRequest, ctx: SampleContext): Promise<ModelMessage> {
    let res: Response;
    try {
      res = await send(this.http, "/responses", { body: this.body(req) }, ctx);
    } catch (err) {
      // A model that doesn't reason refuses the setting: ask once more without it, and remember.
      if (err instanceof ProviderError && err.status === 400 && /Unsupported parameter: 'reasoning/.test(err.message) && !this.plain.has(req.model)) {
        this.plain.add(req.model);
        ctx.emit({ type: "retry", reason: `retrying without reasoning: ${req.model} doesn't take it` });
        return this.sample(req, ctx);
      }
      // A model that doesn't take this effort level says which it does: use the nearest from now on.
      const wanted = this.effort(req);
      const rejected = err instanceof ProviderError && err.status === 400 && err.message.includes(`'${wanted}' is not supported`);
      const effort = rejected ? nearestEffort(err.message, req.effort) : undefined;
      if (!effort || this.effortFor.has(req.model)) throw err;
      this.effortFor.set(req.model, effort);
      ctx.emit({ type: "retry", reason: `retrying with effort ${effort}: ${req.model} doesn't take ${req.effort}` });
      res = await send(this.http, "/responses", { body: this.body(req) }, ctx);
    }
    const d: Draft = { model: req.model, thinking: "", text: "", calls: [], stop: "end_turn", usage: { input: 0, output: 0, cached: 0 } };
    const calls = new Map<number, Draft["calls"][number]>();
    const reasoning: string[] = [];
    for await (const ev of events(this.http, res, ctx.signal)) {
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
          if (e.item?.type === "message" && d.text) d.text += "\n\n";
          if (e.item?.type === "function_call") calls.set(e.output_index ?? calls.size, { name: e.item.name ?? "", args: "" });
          break;
        case "response.function_call_arguments.delta":
          if (calls.has(e.output_index!)) calls.get(e.output_index!)!.args += e.delta ?? "";
          break;
        case "response.output_item.done":
          if (e.item?.type === "function_call") calls.set(e.output_index ?? calls.size, { name: e.item.name ?? "", args: e.item.arguments ?? "" });
          else if (e.item?.type === "reasoning" && e.item.encrypted_content) reasoning.push(e.item.encrypted_content);
          break;
        case "response.completed":
        case "response.incomplete": {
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
          const err = e.response?.error ?? e;
          throw new ProviderError(this.name, err.message ?? "the response failed", { code: err.code });
        }
      }
    }
    d.thinking = d.thinking.trim();
    if (reasoning.length) d.thinkingState = JSON.stringify(reasoning);
    d.calls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, c]) => c);
    return toMessage(PROTOCOL, d, req.messages);
  }

  warm(): Promise<void> {
    return warm(this.http);
  }

  /**
   * Text models from /models, newest first. The API reports no context sizes or effort levels;
   * both come from the family tables above.
   */
  async listModels(signal: AbortSignal = new AbortController().signal): Promise<ModelInfo[]> {
    const res = await send(this.http, "/models", { method: "GET" }, { signal, emit: () => {} });
    const body = (await res.json()) as { data?: { id: string; created?: number }[] };
    const other = /audio|realtime|transcribe|tts|image|embedding|moderation|whisper|dall-e|davinci|babbage|search|sora|healthcare|live/;
    return (body.data ?? [])
      .filter((m) => /^(gpt-|o\d|chatgpt|codex)/.test(m.id) && !other.test(m.id))
      .sort((a, b) => (b.created ?? 0) - (a.created ?? 0))
      .map((m) => {
        const contextWindow = contextWindowOf(m.id);
        const efforts = effortsOf(m.id);
        return {
          id: m.id,
          provider: this.name,
          family: /^(gpt-\d+(\.\d+)?|o\d+|[a-z]+)/.exec(m.id)![0],
          reasoning: reasoningModel(m.id),
          ...(contextWindow ? { contextWindow } : {}),
          ...(efforts?.length ? { efforts } : {}),
          ...(m.created ? { created: m.created } : {}),
        };
      });
  }
}

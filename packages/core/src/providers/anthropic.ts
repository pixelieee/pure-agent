// Anthropic Messages, through the official SDK. The log format is this API's own, so nothing is converted.
import Anthropic from "@anthropic-ai/sdk";
import type { ModelInfo, ModelRequest, Provider, SampleContext } from "../provider.js";
import { fitEffort, type ContentBlockParam, type MessageParam, type ModelMessage } from "../types.js";
import { isForeign } from "./common.js";

const ANTHROPIC_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export interface AnthropicProviderOptions {
  /** Default: `new Anthropic()`, which reads ANTHROPIC_API_KEY and friends. */
  client?: Anthropic;
  /**
   * For Anthropic-compatible endpoints: send only standard Messages fields. Leaves out thinking,
   * output_config (effort), cache_control, betas, fallbacks and eager_input_streaming. Default false.
   */
  compat?: boolean;
}

/**
 * The history without thinking that another provider wrote (its signature would be rejected). Returned as is
 * when there is none, so an Anthropic-only conversation is sent unchanged.
 */
function withoutForeignThinking(messages: MessageParam[]): MessageParam[] {
  const foreign = (m: MessageParam) => Array.isArray(m.content) && m.content.some(isForeign);
  if (!messages.some(foreign)) return messages;
  return messages.map((m) => {
    if (!foreign(m)) return m;
    const content = (m.content as ContentBlockParam[]).filter((b) => !isForeign(b));
    return { ...m, content: content.length ? content : [{ type: "text" as const, text: "(no output)" }] } as MessageParam;
  });
}

export class AnthropicProvider implements Provider {
  readonly name = "anthropic";
  readonly client: Anthropic;
  readonly compat: boolean;

  constructor(options: AnthropicProviderOptions = {}) {
    this.client = options.client ?? new Anthropic();
    this.compat = options.compat === true;
  }

  async sample(req: ModelRequest, { signal, emit }: SampleContext): Promise<ModelMessage> {
    let started = false;
    try {
      const stream = this.client.beta.messages.stream(this.body(req), { signal });
      for await (const ev of stream) {
        started = true;
        if (ev.type !== "content_block_delta") continue;
        if (ev.delta.type === "text_delta") emit({ type: "text", delta: ev.delta.text });
        else if (ev.delta.type === "thinking_delta" && ev.delta.thinking) emit({ type: "thinking", delta: ev.delta.thinking });
      }
      return await stream.finalMessage();
    } catch (err) {
      // API errors and failures before the stream starts (credentials, config) are final.
      // A failure mid-stream is usually a streamed tool input that could not be parsed: retry the turn.
      if (started && !(err instanceof Anthropic.APIError)) Object.assign(err as object, { retryable: true });
      throw err;
    }
  }

  /** The request body. Field order is kept stable: it is part of the prompt-cache prefix. */
  body(req: ModelRequest) {
    const display = req.showThinking ? "summarized" : "omitted";
    const compat = this.compat;
    return {
      model: req.model,
      max_tokens: req.maxTokens,
      system: req.system,
      messages: withoutForeignThinking(req.messages),
      ...(req.tools.length
        ? {
            tools: req.tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: { ...t.inputSchema, type: "object" as const },
              ...(compat ? {} : { eager_input_streaming: true }), // large inputs (file contents) stream as they are generated
            })),
          }
        : {}),
      ...(compat
        ? {}
        : {
            thinking: { type: "adaptive" as const, display: display as "omitted" | "summarized" },
            // Claude has no minimal level: low is the least.
            output_config: { effort: fitEffort(req.effort, ANTHROPIC_EFFORTS) as (typeof ANTHROPIC_EFFORTS)[number] },
            cache_control: { type: "ephemeral" as const },
            ...(req.fallbacks ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
          }),
    };
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const out: ModelInfo[] = [];
    for await (const m of this.client.models.list({ limit: 100 }, { signal })) {
      if (m.lifecycle === "retired") continue;
      const effort = m.capabilities?.effort;
      out.push({
        id: m.id,
        provider: this.name,
        name: m.display_name,
        ...(m.line ? { family: m.line } : {}),
        ...(m.max_input_tokens ? { contextWindow: m.max_input_tokens } : {}),
        ...(m.max_tokens ? { maxOutputTokens: m.max_tokens } : {}),
        ...(effort?.supported
          ? { efforts: ANTHROPIC_EFFORTS.filter((l) => effort[l]?.supported) }
          : {}),
      });
    }
    return out;
  }
}

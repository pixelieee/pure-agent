// Anthropic Messages, through the official SDK. The log format is this API's own, so nothing is converted.
import Anthropic from "@anthropic-ai/sdk";
import type { ModelInfo, ModelRequest, Provider, SampleContext } from "../provider.js";
import { overflowOf, ProviderError } from "./errors.js";
import { fitEffort, type ContentBlock, type Message, type ModelMessage } from "../types.js";
import { ANTHROPIC_EFFORTS } from "../models/anthropic.js";
import { wellFormed } from "../well-formed.js";
import { comingCall, isForeign, writing, written, type ComingCall } from "./common.js";
import { HEADER_MARK, headerSecrets, inTurn, keyRemover, redactValue, type Clean } from "./redact.js";
import { type AddressRemover, addressRemover } from "./redact-address.js";

export interface AnthropicProviderOptions {
  /** Default: `new Anthropic()`, which reads ANTHROPIC_API_KEY and friends. */
  client?: Anthropic;
  /**
   * For Anthropic-compatible endpoints: send only standard Messages fields. Leaves out thinking,
   * output_config (effort), cache_control, betas, fallbacks and eager_input_streaming. Default false.
   */
  compat?: boolean;
  /** Put `[address]` for the client's base URL in errors, for an endpoint that may be private. Default false. */
  hideAddress?: boolean;
  /** The provider's name, in errors, model lists and saved logs. Default: "anthropic". */
  name?: string;
}

/**
 * The history without what only another API understands: thinking that it wrote (its signature would be rejected), and the
 * state that it put on a call. Returned as is when there is none, so an Anthropic-only conversation is sent unchanged.
 */
function withoutForeignState(messages: Message[]): Message[] {
  const foreign = (m: Message) => Array.isArray(m.content) && m.content.some(isForeign);
  if (!messages.some(foreign)) return messages;
  return messages.map((m) => {
    if (!foreign(m)) return m;
    const content = (m.content as ContentBlock[]).flatMap((b): ContentBlock[] => {
      if (!isForeign(b)) return [b];
      if (b.type === "thinking") return [];
      const { signature: _, ...call } = b;
      return [call];
    });
    return { ...m, content: content.length ? content : [{ type: "text" as const, text: "(no output)" }] } as Message;
  });
}

/** Mid-stream Anthropic SSE error types that are transient (their pre-stream HTTP equivalents are 529 and 500). */
const TRANSIENT_STREAM_ERRORS = new Set(["overloaded_error", "api_error"]);
/** Cause codes that indicate a timed-out stream read (capped at timeout retries in @pure-agent/core). */
const STREAM_TIMEOUT_CODES = new Set(["UND_ERR_BODY_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "ETIMEDOUT"]);

function apiErrorType(err: InstanceType<typeof Anthropic.APIError>): string | undefined {
  const nested = (err.error as { error?: { type?: unknown } } | undefined)?.error?.type;
  if (typeof nested === "string") return nested;
  const direct = (err as { type?: unknown }).type;
  return typeof direct === "string" ? direct : undefined;
}

function isStreamTimeout(err: unknown): boolean {
  if (err instanceof Anthropic.APIConnectionTimeoutError) return true;
  let cur: unknown = err;
  for (let i = 0; i < 8 && cur && typeof cur === "object"; i++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === "string" && STREAM_TIMEOUT_CODES.has(code)) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

export class AnthropicProvider implements Provider {
  readonly name: string;
  readonly client: Anthropic;
  readonly compat: boolean;
  /** Takes the keys and header values that the endpoint was sent, and may quote in its error text, out of that. */
  private readonly clean: Clean;
  /** The same for its address, when that is to be hidden. */
  private readonly withoutAddress: AddressRemover;

  constructor(options: AnthropicProviderOptions = {}) {
    this.name = options.name ?? "anthropic";
    this.client = options.client ?? new Anthropic();
    this.compat = options.compat === true;
    const { apiKey, authToken } = this.client;
    this.clean = inTurn([
      ...[apiKey, authToken].map((key) => keyRemover(key)),
      // The SDK sends these beside the key.
      ...headerSecrets(process.env.ANTHROPIC_CUSTOM_HEADERS).map((value) => keyRemover(value, HEADER_MARK)),
    ]);
    this.withoutAddress = options.hideAddress ? addressRemover(this.client.baseURL) : (text) => text;
    // The SDK prints stream data that it can't parse. A logger of the caller's own is theirs.
    if (this.client.logger === console) {
      const print =
        (level: "error" | "warn" | "info" | "debug") =>
        (...args: unknown[]) =>
          console[level](...(this.redact(args) as unknown[]));
      this.client.logger = { error: print("error"), warn: print("warn"), info: print("info"), debug: print("debug") };
    }
  }

  async sample(req: ModelRequest, { signal, emit }: SampleContext): Promise<ModelMessage> {
    let started = false;
    /** The calls that have begun, by the index of their block: a relay may send blocks that overlap. */
    const calls = new Map<number, ComingCall>();
    /** The one that ended last: told of when another block begins. */
    let ended: ComingCall | undefined;
    let stream: ReturnType<Anthropic["beta"]["messages"]["stream"]> | undefined;
    try {
      stream = this.client.beta.messages.stream(wellFormed(this.body(req)), { signal });
      for await (const ev of stream) {
        started = true;
        if (ev.type === "content_block_start") {
          for (const e of written(ended)) emit(e);
          ended = undefined;
          if (ev.content_block.type === "tool_use") calls.set(ev.index, comingCall(calls.size, ev.content_block.name));
        }
        if (ev.type === "content_block_stop") ended = calls.get(ev.index) ?? ended;
        if (ev.type !== "content_block_delta") continue;
        const call = calls.get(ev.index);
        if (ev.delta.type === "input_json_delta" && call) for (const e of writing(call, ev.delta.partial_json)) emit(e);
        if (ev.delta.type === "text_delta") emit({ type: "text", delta: ev.delta.text });
        else if (ev.delta.type === "thinking_delta" && ev.delta.thinking) emit({ type: "thinking", delta: ev.delta.thinking });
      }
      return (await stream.finalMessage()) as unknown as ModelMessage;
    } catch (err) {
      // If the socket broke after `message_stop` already completed the response, return that message instead of re-sending.
      if (!signal.aborted && err instanceof Anthropic.APIConnectionError) {
        const completed = stream?.receivedMessages?.at(-1);
        if (completed) return completed as unknown as ModelMessage;
      }
      // A request too large for the window is typed, so the agent can compact and retry.
      if (err instanceof Anthropic.APIError) {
        const type = apiErrorType(err);
        const overflow = overflowOf(this.name, err.status, err.message, type, { strict413: true });
        if (overflow) throw this.redact(Object.assign(overflow, { cause: err }), req.model);
      }
      this.redact(err, req.model);
      // Failures before the stream connects (credentials, config, HTTP errors) are final.
      // Once connected (HTTP 200), a dropped connection, empty/truncated stream, parse error or
      // transient mid-stream SSE error (`overloaded_error` / `api_error`) retries the turn.
      const connected = started || stream?.response !== undefined;
      if (connected && !signal.aborted && !(err instanceof Anthropic.APIUserAbortError) && err && typeof err === "object") {
        const type = err instanceof Anthropic.APIError ? apiErrorType(err) : undefined;
        const streamFailure =
          !(err instanceof Anthropic.APIError) ||
          err instanceof Anthropic.APIConnectionError ||
          (err.status === undefined && type !== undefined && TRANSIENT_STREAM_ERRORS.has(type));
        if (streamFailure) {
          const patch = isStreamTimeout(err) ? { retryable: true, code: "STREAM_STALLED" } : { retryable: true };
          try {
            Object.assign(err, patch);
          } catch {
            // Leave a frozen or non-extensible error intact rather than masking it with a TypeError.
          }
        }
      }
      throw err;
    }
  }

  /** The endpoint's error text may quote the key, token or header it was sent, and its address. Errors are changed in place. */
  private redact(value: unknown, model?: string): unknown {
    return redactValue(value, (text) => this.withoutAddress(this.clean(text), model));
  }

  /** The request body. Field order is kept stable: it is part of the prompt-cache prefix. */
  body(req: ModelRequest) {
    const display = req.showThinking ? "summarized" : "omitted";
    const compat = this.compat;
    return {
      model: req.model,
      max_tokens: req.maxTokens,
      system: req.system,
      // Our message types have the Messages API's JSON shape: sent as they are.
      messages: withoutForeignState(req.messages) as unknown as Anthropic.Beta.BetaMessageParam[],
      ...(req.tools.length
        ? {
            tools: req.tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: { ...t.inputSchema, type: "object" as const },
              ...(compat ? {} : { eager_input_streaming: true }), // large inputs (file contents) stream as they are generated
            })),
            ...(req.toolChoice === "none" ? { tool_choice: { type: "none" as const } } : {}),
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
    try {
      return await this.list(signal);
    } catch (err) {
      this.redact(err);
      throw err;
    }
  }

  private async list(signal?: AbortSignal): Promise<ModelInfo[]> {
    const out: ModelInfo[] = [];
    const { data: page, response } = await this.client.models.list({ limit: 100 }, { signal }).withResponse();
    // The SDK takes a web page for an empty list.
    if (!page.data.length && !response.headers.get("content-type")?.includes("json")) throw new ProviderError(this.name, "unexpected model list");
    for await (const m of page) {
      if (m.lifecycle === "retired") continue;
      const effort = m.capabilities?.effort;
      out.push({
        id: m.id,
        provider: this.name,
        name: m.display_name,
        ...(m.line ? { family: m.line } : {}),
        ...(m.max_input_tokens ? { contextWindow: m.max_input_tokens } : {}),
        ...(m.max_tokens ? { maxOutputTokens: m.max_tokens } : {}),
        ...(effort?.supported ? { efforts: ANTHROPIC_EFFORTS.filter((l) => effort[l]?.supported) } : {}),
      });
    }
    return out;
  }
}

/** What kind of failure an error from the Anthropic SDK is, so a front end can explain it without importing the SDK. */
export type AnthropicFailure = "authentication" | "connection" | "rate_limit" | "bad_request" | "api" | "no_credentials";

/** The kind of an Anthropic SDK error; undefined for any other error. */
export function anthropicFailure(err: unknown): AnthropicFailure | undefined {
  if (err instanceof Anthropic.AuthenticationError) return "authentication";
  if (err instanceof Anthropic.APIConnectionError) return "connection";
  if (err instanceof Anthropic.RateLimitError) return "rate_limit";
  if (err instanceof Anthropic.BadRequestError) return "bad_request";
  if (err instanceof Anthropic.APIError) return "api";
  if (err instanceof Anthropic.AnthropicError && /authentication/i.test(err.message)) return "no_credentials";
  return undefined;
}

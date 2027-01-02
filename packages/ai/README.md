# @pure-agent/ai

The model layer of Pure Agent Core. It defines one message format, a `Provider` interface that turns a
request in that format into one model turn, and adapters for three APIs: Anthropic Messages, OpenAI
Responses and OpenAI Chat Completions (DeepSeek, Kimi, GLM, Qwen, vLLM, Ollama and other
compatible hosts). It also holds the model catalog: defaults, aliases, context windows and effort levels.

It knows nothing about agents, tools that run, or files. The agent loop is
[`@pure-agent/core`](../core).

## Install

Not on npm yet. Build the repository (see the [root README](../../README.md#install)), then import
`@pure-agent/ai` from inside the workspace. Node.js 20 or later. The only runtime dependency is
`@anthropic-ai/sdk`, used by the Anthropic adapter.

## Example

One model turn on OpenAI, streaming the text:

```ts
import { ResponsesProvider } from "@pure-agent/ai";

const provider = new ResponsesProvider({ apiKey: process.env.OPENAI_API_KEY });
const message = await provider.sample(
  {
    model: "gpt-6.3-astra",
    system: "Answer in one line.",
    messages: [{ role: "user", content: "Name three prime numbers." }],
    tools: [],
    maxTokens: 1024,
    effort: "low",
    showThinking: false,
    fallbacks: false,
  },
  { signal: AbortSignal.timeout(60_000), emit: (e) => e.type === "text" && process.stdout.write(e.delta) },
);
console.log(`\n${message.stop_reason}, ${message.usage.output_tokens} output tokens`);
```

```
2, 3, 5
end_turn, 11 output tokens
```

## API

### Messages

| Export | What it is |
|---|---|
| `Message`, `Content`, `ContentBlock` | A conversation message. The JSON shape matches the Anthropic Messages format, so logs stay portable; no vendor SDK type is exposed |
| `TextBlock`, `ImageBlock`, `ThinkingBlock`, `RedactedThinkingBlock`, `ToolUseBlock`, `ToolResultBlock` | The content block variants, told apart by `type` |
| `ModelMessage`, `ModelStopReason`, `ModelUsage` | One model turn as a provider returns it |
| `Usage` | Token counts summed over a run: `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens` |
| `ToolDefinition`, `JSONSchema` | A tool as the model sees it: name, description, input schema |
| `ModelEvent` | What a provider streams: `text`, `thinking`, `call_writing`, `call_written`, `retry` |
| `Effort`, `EFFORT_LEVELS`, `fitEffort(want, levels)` | Effort levels, least first, and the level to send to a model that takes only some |

### Providers

| Export | What it is |
|---|---|
| `Provider` | The interface: `name`, `sample(request, ctx)`, optional `listModels(signal)`, `transcribe(recording, signal)` and `warm()` |
| `ModelRequest`, `SampleContext`, `ModelInfo` | A turn's request, the streaming context, a model as `listModels` reports it |
| `Recording`, `AUDIO_ENDINGS`, `audioKind` | What `transcribe` takes: the bytes, their media type and the speech model, which finds out the language. The OpenAI-style providers send it to `/audio/transcriptions` and return the words. `AUDIO_ENDINGS` lists the media types, and `audioKind` finds the one in what a browser gives (`audio/webm;codecs=opus`). A recording is sent again only when the host can't have worked on it: no connection, a 429 or a 503 |
| `AnthropicProvider` | Anthropic Messages. Options: `client` (an `Anthropic` instance), `compat` (send only standard fields, for Anthropic-compatible endpoints), `hideAddress` (`[address]` stands for the client's base URL in errors), `name` (default `anthropic`) |
| `ResponsesProvider` | OpenAI Responses. Options: `apiKey`, `baseURL`, `name`, plus the HTTP options |
| `ChatProvider` | Chat Completions. Options: `baseURL`, `apiKey`, `name`, `reasoningEffort`, plus the HTTP options |
| `HttpOptions` | `maxRetries` (see below), `retryBaseMs` (500), `idleTimeoutMs` (no response or a pause in the stream: 60 s for api.openai.com, else 120 s), `connectTimeoutMs` (30 s), `headers` |
| `ProviderError` | A failed call: `provider`, `status`, `code`, `retryable`, `retries`, `timeouts`. Its message never contains the base URL, unless that is OpenAI's own: `[address]` stands in its place |
| `ContextOverflowError` | A `ProviderError` for a request larger than the context window, from every provider; `tokens` and `limit` when the API gave them. `isContextOverflow(err)` tests for it |
| `overflowOf(provider, status, message, code?)` | The overflow error for an API error's text and code, or `undefined`: for a provider of your own |
| `estimateTokens(text \| blocks)`, `estimateMessages(messages)` | A token estimate with no tokenizer: one per CJK character, UTF-8 bytes / 4 for other text, 1,600 per image |
| `useEnvProxy(env)` | Route requests through `HTTPS_PROXY` / `HTTP_PROXY` (Node 24+). Process-wide: for applications to call |
| `toChatMessages`, `toResponsesInput`, `anthropicFailure` | The adapters' conversions, exported for tests and other front ends |

Until a response is accepted, the adapter retries. The OpenAI-style adapters report each retry as a `retry` event;
the Anthropic SDK retries by its own rules (twice by default). After that an adapter retries nothing: it throws a
`retryable` error, and the agent loop in `@pure-agent/core` sends the turn again. Default limits per request:

| Failure | Retries | Wait before each |
|---|---|---|
| The connection dropped, the system's own connect timeout, or a name lookup that may work later | 10 | 0.5 s, doubling to 8 s, with jitter: about 40 s in all |
| 408, 409, 429 or 5xx | 10 | The same, or what `Retry-After` says; over a minute is not retried |
| The host refused, was not found, or took over `connectTimeoutMs` | 3 | The same |
| No answer within `idleTimeoutMs` | 2 | The same |
| Any mix | 10 | |

An error inside a stream that says the same (`server_error`, `overloaded_error`, `rate_limit_exceeded`, a status as its
code) is `retryable`; a spent quota is not.

`maxRetries` replaces the 10 and the 3; the 2 only gets smaller. By default `listModels` stops after 3, as someone is
waiting for it. A `retryable` error says how many were made (`retries`, and in `timeouts` those after no answer), and
the agent loop takes them off its own, so one lasting failure is not retried by both.

### Registry and catalog

| Export | What it is |
|---|---|
| `PROVIDERS`, `ProviderName`, `isProvider` | `anthropic`, `openai`, `openai-compatible` |
| `createProvider(name, env)` | The one place that turns a provider name and environment variables into a `Provider` (undefined for `anthropic`, which the agent builds itself) |
| `splitModel(spec)` | `"openai/gpt-6.2-sol"` to `{ provider, model }`; a prefix that is not a provider stays in the id |
| `apiOf(name, providers)`, `API_NAMES` | The API format a provider speaks, and the formats' names for display |
| `endpointLabel(name, env)` | Where requests go, for display: a variable's name, never a private URL |
| `DEFAULT_MODEL`, `DEFAULT_MODELS` | The default model overall and per provider |
| `resolveModel(id)` | `opus`, `sonnet`, `haiku`, `fable` to the current Claude ids |
| `ANTHROPIC_EFFORTS`, `effortsOf(id)`, `contextWindowOf(id)`, `reasoningModel(id)` | Facts the APIs do not report |
| `familyOf(id)` | The family of a model id, for grouping |

## Writing a provider

Implement `Provider`: turn `request.messages` (Anthropic Messages format) into your API's request, stream
`text` and `thinking` deltas through `ctx.emit`, honour `ctx.signal`, and resolve with a `ModelMessage`
whose `content` holds `text`, `thinking` and `tool_use` blocks. Throw an error with `retryable: true` to
make the loop retry the turn, and set `retries` on it if you already sent the request again yourself.

## Documentation

- [ARCHITECTURE.md](../../ARCHITECTURE.md): where this package sits.
- [Providers and models](../code/docs/providers-and-models.md): how Pure Code chooses and configures them.
- [CHANGELOG.md](CHANGELOG.md).

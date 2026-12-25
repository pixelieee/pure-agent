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
| `ModelEvent` | What a provider streams: `text`, `thinking`, `retry` |
| `Effort`, `EFFORT_LEVELS`, `fitEffort(want, levels)` | Effort levels, least first, and the level to send to a model that takes only some |

### Providers

| Export | What it is |
|---|---|
| `Provider` | The interface: `name`, `sample(request, ctx)`, optional `listModels(signal)` and `warm()` |
| `ModelRequest`, `SampleContext`, `ModelInfo` | A turn's request, the streaming context, a model as `listModels` reports it |
| `AnthropicProvider` | Anthropic Messages. Options: `client` (an `Anthropic` instance), `compat` (send only standard fields, for Anthropic-compatible endpoints) |
| `ResponsesProvider` | OpenAI Responses. Options: `apiKey`, `baseURL`, `name`, plus the HTTP options |
| `ChatProvider` | Chat Completions. Options: `baseURL`, `apiKey`, `name`, `reasoningEffort`, plus the HTTP options |
| `HttpOptions` | `maxRetries` (3), `retryBaseMs` (500), `idleTimeoutMs` (no response or a pause in the stream: 60 s for api.openai.com, else 120 s), `connectTimeoutMs` (30 s), `headers` |
| `ProviderError` | A failed call: `provider`, `status`, `code`. Its message never contains the base URL |
| `ContextOverflowError` | A `ProviderError` for a request larger than the context window, from every provider; `tokens` and `limit` when the API gave them. `isContextOverflow(err)` tests for it |
| `overflowOf(provider, status, message, code?)` | The overflow error for an API error's text and code, or `undefined`: for a provider of your own |
| `estimateTokens(text \| blocks)`, `estimateMessages(messages)` | A token estimate with no tokenizer: one per CJK character, UTF-8 bytes / 4 for other text, 1,600 per image |
| `useEnvProxy(env)` | Route requests through `HTTPS_PROXY` / `HTTP_PROXY` (Node 24+). Process-wide: for applications to call |
| `toChatMessages`, `toResponsesInput`, `anthropicFailure` | The adapters' conversions, exported for tests and other front ends |

Every adapter retries a failed connection or a 408, 409, 429 or 5xx response before anything has streamed,
and reports each retry as a `retry` event. An adapter retries nothing after output
starts: it throws a `retryable` error, and the agent loop in `@pure-agent/core` sends the turn again.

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
make the loop retry the turn.

## Documentation

- [ARCHITECTURE.md](../../ARCHITECTURE.md): where this package sits.
- [Providers and models](../code/docs/providers-and-models.md): how Pure Code chooses and configures them.
- [CHANGELOG.md](CHANGELOG.md).

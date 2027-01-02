# Changelog

All notable changes to `@pure-agent/ai` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- The model event `call_writing`: a piece of the arguments of a tool call, as they come, with all three API formats. It and
  `call_written` have the number of the call within the reply, `index`.
- The model event `call_written`: a tool call is written whole and the reply goes on after it. All three API formats send it when
  the next call begins, the Anthropic and Responses formats also when text or another item follows.
- `Provider.transcribe(recording, signal)`: speech to text. `ResponsesProvider` and `ChatProvider` send the recording to
  `/audio/transcriptions`, OpenAI's transcription API, which many compatible hosts offer too.
- `ModelRequest.cacheKey`: the Responses and Chat Completions providers send it as `prompt_cache_key` to
  `api.openai.com` (only there, at most 64 characters), so requests of one conversation find their cached prefix more
  often.
- `API_NAMES` and `apiOf(name, providers)`: the API format a provider speaks, for display.
- `ChatProvider` works with tool calls of Gemini through Google's Chat Completions endpoint: the `extra_content` of a call
  (Gemini's thought signature) is kept as `ToolUseBlock.signature` and goes back with the call, to the host that gave it, unless the model refuses it. Its model ids
  are shown and sent without `models/`. This follows recorded answers; it has not been tried with Google's own endpoint.
- `createProvider(name, env, providers, { maxRetries })`: how often a request is sent again, instead of the provider's own
  number.
- `brokenArguments(input)`: why the arguments of a tool call were not valid JSON.
- `AnthropicProvider` takes a `name`, for an endpoint of another's.

### Changed

- The error for a stream that stalled has `code: "STREAM_STALLED"`.
- The Responses and Chat Completions providers send a request again up to ten times after a dropped connection (about 40
  seconds), instead of three, and twice after no answer, instead of three times. After an error status it is still
  three, and so it is for a model list. `maxRetries` sets the limit for all of them, except that two after no answer is
  the most.
- `ProviderError.retries`, on a `retryable` error: how often the provider had already sent the request again, and
  `timeouts`, how many of those followed no answer. `@pure-agent/core` counts them towards its own limits.
- `ChatProvider` leaves out a refused `reasoning_effort` for that model and level only, and recognizes a refusal in Gemini's
  words ("Thinking level MEDIUM is not supported"). It left the field out of every later request before.

### Fixed

- `createProvider` gives a provider of your own with `"api": "anthropic"` its own name, as it does for the other APIs. It was
  `anthropic`, also in its errors.
- A provider of your own with `api: "anthropic"` is sent its own key and headers only, not those of `ANTHROPIC_CUSTOM_HEADERS`.
- An endpoint's error text no longer brings the API key into an error, a `retry` event or a log: `[API key]` stands in
  its place, for every provider, also for a key that the endpoint shortened (`sk-abc***wxyz`), and in what the Anthropic SDK prints on stderr.
- A request never holds half a surrogate pair, such as an emoji that was cut in two: U+FFFD stands in its place. Hosts refuse
  the whole request for it, and as it stayed in the conversation, every later request failed as well.
- A server error, an overload or a rate limit that an OpenAI-style endpoint reports inside a stream is `retryable`, as the same status before the stream is. A 408, 409, 429 or 5xx is retried up to 10 times, not 3.
- `ResponsesProvider` shows the message of an `error` stream event that holds it in `error`, instead of "the response
  failed".
- `ChatProvider` sends the model's thinking (`reasoning_content`) back with every turn, not only within the current one: each new
  prompt changed messages already sent, and the host's prompt cache was lost. A host that refuses it gets the current turn's only.
- Behind an HTTPS proxy, an interrupt or the connect timeout now ends a request at once while the proxy tunnel is
  still being set up. Before, neither had any effect until the tunnel opened.
- `AnthropicProvider` now marks mid-stream connection drops (`APIConnectionError`, with `code: "STREAM_STALLED"` on
  stream read timeouts), empty or cut-off HTTP 200 streams, and transient mid-stream SSE errors (`overloaded_error`,
  `api_error`) as `retryable`, returns the completed message if the socket breaks after `message_stop`, and never
  marks aborted streams `retryable` (#218).
- Reading a non-OK HTTP error response body in `send()` now times out at `idleTimeoutMs` (cancelling the stalled
  body so retryable 408/409/429/5xx responses retry instead of hanging forever) and honours `signal` aborts
  immediately (#220).
- `ChatProvider` and `ResponsesProvider` read a model list up to 16 MB, and the body of an error up to a megabyte.
- `[API key]` in an error now also stands for the key in base64, and `[header value]` for a value of
  `ANTHROPIC_CUSTOM_HEADERS`: also for a short one that is alone in base64, or right beside the letters of another alphabet.
- An endpoint's error names the address as `[address]`, as the docs say. `AnthropicProvider` does so with `hideAddress`,
  which `createProvider` sets for a provider of your own. The name of the model that was asked for stays readable, and so
  does a host whose name only holds that of the endpoint. A password and the values of a query in the address are hidden too,
  in each way to write them.
- An error body that is an array around the error, as Gemini sends it, shows its message instead of the JSON.
- `AnthropicProvider.listModels()` throws when a web page answers, instead of returning an empty list.
- A model id that is the name of something every object in JavaScript has, such as `constructor`, goes to Anthropic's API as it is,
  and no longer as a request without a model.
- `ResponsesProvider` caches the supported effort levels a model reports on a 400 refusal and fits each subsequent request to them,
  instead of pinning the model to its first fallback effort and ignoring later effort changes.

## [0.1.0] - 2026-12-17

The package was split out of `@pure-agent/core` (#72); the entries below include the
history of that code while it lived in core.

### Added

- `JSONSchema` has `null`, `additionalProperties`, `anyOf`, `const`, `minItems`, `maxItems`, `title` and `format`.
- `ModelRequest.toolChoice: "none"` on Anthropic, Responses and Chat Completions.
- The package itself: the model layer, with no dependency on the agent loop (#72).
- Its own message types (`Message`, `ContentBlock`, `ModelMessage`, ...), in the Anthropic Messages JSON
  shape, so no vendor SDK type is part of the API (#74).
- The `Provider` interface (`sample`, `listModels`, `warm`) and `AnthropicProvider`, with compatible mode for
  Anthropic-compatible endpoints (#28, #22).
- A fetch transport with retries, backoff, `retry-after`, server-sent events and proxy support (#29).
- `ChatProvider` for OpenAI-compatible Chat Completions hosts (#30).
- `ResponsesProvider` for the OpenAI Responses API, with reasoning summaries (#31).
- The model catalog: defaults per provider, Claude aliases, OpenAI context windows (#51) and effort levels
  by model family, with the effort fitted to what the model takes (#52).
- The provider registry: `createProvider`, `splitModel`, `endpointLabel` (#72).
- `noticeBlock` and `isNotice`: harness context in a user message; Chat Completions no longer treats a
  message of tool results and notices as the start of a new turn.
- Images in tool results reach Chat Completions and Responses hosts: the text goes in the tool output, the
  images in a user message right after it.
- `ContextOverflowError`: every provider types a request too large for the context window (Anthropic's
  "prompt is too long" and 413, OpenAI's `context_length_exceeded`, OpenAI-compatible hosts' wording), with the
  reported size and limit. `overflowOf()` classifies an error for a custom provider. `ProviderError` moved to
  `providers/errors.ts` (same export).
- `estimateTokens()` and `estimateMessages()`: a tokenizer-free estimate that counts CJK text per character.

### Changed

- The default OpenAI model is `gpt-6.3-astra` (was `gpt-6.2-astra`). Its input limit is the same 922,000 tokens:
  the API refused a 930,000-token request (December 2026).

### Fixed

- A request that got no response after it was sent waited for ever (the idle timeout started only with the
  response): a connection that died on the way, often one kept open through a proxy, left the session on
  "Sending" until interrupted. It now times out like a stalled stream (`no answer (nothing for N s)`) and is
  sent again on a new connection. The limit is 60 s for api.openai.com, whose longest pause between events
  was measured at 5 s during long reasoning, and stays 120 s elsewhere.
- On the Chat and Responses paths, a stream that stalls, breaks off or ends before the response is complete is
  `retryable`, so the agent sends the turn again (twice at most), as it does on the Anthropic path. A connection
  reset or timeout that outlasts the transport's retries is `retryable` too; a refused port or an unknown host is
  not. `ProviderError` has a `retryable` field (#181).
- Chat Completions and Responses keep tool call IDs unique after compaction (#145).
- Custom Responses providers now list models with vendor-specific IDs.
- Chat Completions tool calls are split by id, and errors inside a stream are surfaced (#35).
- A cold connection no longer fails on a 10-second connect timeout (#43).
- A Chat Completions or Responses stream that ends before the protocol says the response is over (no
  `finish_reason` or `[DONE]`; no `response.completed` or `response.incomplete`) is a `ProviderError`, not
  a truncated answer that stopped at `end_turn` (#112).
- SSE stream reading ignores a socket break or stall after protocol completion instead of reissuing the turn,
  treats EOF mid-JSON as a retryable incomplete stream while keeping complete EOF payloads, and honours an
  already-aborted signal immediately (#184).

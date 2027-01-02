# Providers and models

pure speaks three model APIs through three built-in providers, and any host you add yourself.

| Provider | API | Credentials | Default model |
|---|---|---|---|
| `anthropic` | Anthropic Messages | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, or a profile from `ant auth login` | `claude-opus-5-5` |
| `openai` | OpenAI Responses | `OPENAI_API_KEY`; optional `OPENAI_BASE_URL` | `gpt-6.3-astra` |
| `openai-compatible` | Chat Completions on any compatible host (DeepSeek, Kimi, GLM, Qwen, vLLM, Ollama, ...) | `OPENAI_BASE_URL`, and usually `OPENAI_API_KEY` | none: pass `-m` |

pure never prints the value of `OPENAI_BASE_URL` or a custom provider's URL: `/status` shows the
variable's name, or `providers.<name> in config.json`, and an endpoint's error names the address as `[address]`.

## Choosing a provider

The first of these that is set decides:

1. `--provider <name>` (`-P`).
2. A provider prefix on `-m`: `-m openai/gpt-6.2-sol`, `-m deepseek/deepseek-chat` (a provider of your own).
3. `PURE_PROVIDER`.
4. The provider saved in `~/.pure/config.json` (`/model` and the first-run setup write it), or in a project's
   `.pure/config.json`, which comes before yours.
5. A provider prefix on `PURE_MODEL`, else on the saved model. The saved one counts also when `-m` or `PURE_MODEL` names another
   model without a provider.
6. Only when none of these names one: the credentials that are set: Anthropic's, else `OPENAI_API_KEY`.
7. `anthropic`, which then reports the missing credentials.

### When the chosen provider can't be used

When one of 1 to 5 names a provider that lacks its key, that is not there, or whose entry in `providers` has a mistake, pure uses
no other one in its place, whatever keys are set: a prompt goes only where you sent it. The same holds when no
flag and no variable names one and your `config.json` can't be read, or its `provider` is no name: nobody can tell what you chose
there, and a project's file does not stand in for it. The message names the provider and what is
missing, a variable by its name only:

```text
pure: the saved provider "corp" can't be used: CORP_KEY is not set
```

| Start | What happens |
|---|---|
| The TUI | The [setup](quickstart.md#no-key-yet) opens before anything is sent. A provider whose key is set can be chosen there as it is |
| A one-shot run, `--json`, `--plain` | pure ends with exit code 2 |
| `--rpc` | A provider named by `-P` or `-m`: exit code 2. By a variable or the settings: pure starts with `needsSetup` and the `problem` ([JSON and RPC](json-and-rpc.md)) |

Exceptions:

| | |
|---|---|
| `-P` with a name that is no provider at all | Exit code 2 everywhere, the TUI too |
| A provider without any model: none is named, and it has no default | Exit code 2 everywhere, `--rpc` too. After a `remove_provider` it is a `problem` instead |
| `anthropic` without credentials | A one-shot run ends with exit code 1, as its request fails. `--rpc` starts with `needsSetup`, also with `-P`. The TUI opens the setup, or with `-P` or `-m` says what to set |

- **A project's file** is not your choice. When the provider in it can't be used here, pure says so with the name of the file and
  goes on as if the file named no provider and no model. When it can be used, pure says at the start that it comes before yours, or
  that it is used although you have saved none.
- **An earlier conversation** (`-c`, `--resume`, `open`) goes on with the provider that is chosen now, whichever it was held with.
- **An agent with a model of its own** whose provider can't be used: that call is an error, and the task goes on.
- `openai-compatible` needs only its `OPENAI_BASE_URL`; a server of your own may take no key.

Only a provider name counts as a prefix. A gateway id such as `openai/vendor/glm-5.4` keeps everything
after `openai/`. `--provider` and a different prefix on `-m` together are an error.

The model ids of the official Anthropic and OpenAI APIs have no slash. So `-m corp/some-model`, or such a `PURE_MODEL` or saved
model, is an error when `corp` is no provider that is set up and the model would go to one of these. With `openai-compatible`, a
provider of your own, or a base URL in `ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL`, it is an id with a slash. `/model` and `set` over
`--rpc` refuse such a model too.

`/status` shows the provider and why it was chosen.

## Choosing a model

1. `-m <id>` (`--model`).
2. `PURE_MODEL`, else the model saved in a settings file. Without a prefix it applies to the provider the
   environment picks, not to a different one chosen with `--provider`.
3. For `anthropic`: `ANTHROPIC_MODEL`.
4. The provider's default (table above). `openai-compatible` has none: pure stops with
   `the openai-compatible provider needs a model: -m <id>`.

On `anthropic`, `opus`, `sonnet`, `haiku` and `fable` stand for the current Claude models.

`/model` switches model or provider during a session and keeps the conversation. See
[Slash commands](slash-commands.md#model).

### Examples

```sh
pure -m openai/gpt-6.2-sol                          # OpenAI, chosen by the prefix
pure -P deepseek                                     # a provider of your own (below), by name
OPENAI_BASE_URL=http://localhost:11434/v1 pure -P openai-compatible -m qwen3   # a local server
pure -m sonnet                                       # Anthropic, an alias
```

## Your own providers

In the TUI, `/provider` adds one without leaving the session; see [/provider](slash-commands.md#provider). With no
key set, pure starts with a setup that does the same: pick a provider you already have in the settings, add an
endpoint by its API format, or give an official OpenAI or Anthropic key. By hand:

Add providers under `providers` in `~/.pure/config.json`. Each has a name, the API it speaks, its base URL,
and the environment variable that holds its key:

```json
{
  "providers": {
    "deepseek": { "api": "chat", "baseURL": "https://api.deepseek.com/v1", "keyEnv": "DEEPSEEK_API_KEY", "model": "deepseek-chat" },
    "gemini": { "api": "chat", "baseURL": "https://generativelanguage.googleapis.com/v1beta/openai", "keyEnv": "GEMINI_API_KEY" },
    "local": { "api": "chat", "baseURL": "http://localhost:11434/v1", "model": "qwen3" },
    "relay": { "api": "anthropic", "baseURL": "https://relay.example.com", "keyEnv": "RELAY_API_KEY" }
  }
}
```

| Field | Meaning |
|---|---|
| `api` | `chat` (OpenAI Chat Completions; most compatible hosts), `responses` (OpenAI Responses) or `anthropic` (Messages, in compatible mode) |
| `baseURL` | Where requests go: `http://` or `https://` |
| `keyEnv` | The variable with the key. It is all that this provider is sent of your environment: `ANTHROPIC_CUSTOM_HEADERS`, for instance, applies to Anthropic only. Leave it out for a server that needs none. End it in `_API_KEY`: shell commands see a variable whose name does not [look like a credential](permissions-and-security.md#secrets-in-the-environment), such as `RELAY_KEY`, and of `credentials.json` only names like `RELAY_API_KEY`, in capitals, are read at start (a key saved under another name: set the provider up again in `/provider` and save the key) |
| `model` | The model when none is given. Without it, pass `-m` |

Use one with `-P <name>`, `-m <name>/<id>`, `PURE_PROVIDER`, or `/model <name>/<id>`; its models join the
`/model` picker under its name while its key is set. A key never goes in the settings file (a provider with
an `apiKey` field is rejected), and `/status` shows `providers.<name> in config.json`, not the URL. Names
may not be those of built-in providers. Providers are read only from your own settings file: a
`.pure/config.json` in a project could otherwise send your keys to a host of its choosing, so one there is
ignored with a warning.

Gemini works through Google's Chat Completions endpoint, as in the example. It lists its models as `models/<id>`; pure
shows and sends the plain id, and takes both. Gemini signs its tool calls (`extra_content`) and refuses a call that comes
back without the signature, so pure keeps it with the call in the session and sends it back, to that host only. This has
been tested with a local server that answers in its format, not yet with Google's endpoint itself.

Providers may share a `keyEnv`, also `OPENAI_API_KEY`: they then use the same key, so replacing the OpenAI key in
`/provider` replaces it for all of them. Type a key for one of them there, and it gets a variable of its own.
While a provider has settings for **This session only**, later model, effort and view changes, and the model lists
fetched meanwhile, stay in memory too. **Save it** for that provider ends this. `/provider` does not list
Anthropic: after **This session only** for it in the first-run setup, saving resumes at the next start.

## Effort

Effort is how much the model reasons before it answers. Levels, least first: `minimal`, `low`, `medium`,
`high`, `xhigh`, `max`. The default is `high`. Set it with `-e`, `PURE_EFFORT`, the `effort` setting,
`/effort` or Alt+E.

| API | Sent as | When the model does not take the level |
|---|---|---|
| Anthropic Messages | `output_config` effort (not in compatible mode) | Claude has no `minimal`; `low` is the least |
| OpenAI Responses | `reasoning.effort` | pure knows the levels of each OpenAI model family and sends the nearest one the model takes. If the API still rejects a level, pure asks again with the nearest level the error lists |
| Chat Completions (compatible hosts) | `reasoning_effort` | A host that rejects the field or the level is asked again without it, and the model then uses its own default. pure leaves that level out for that model until it is started again |

The nearest level is the highest one below the level you chose, else the lowest one the model takes.
pure says when it changes the level. Models that do not reason (the GPT-4 generation, for example) get no
effort setting.

## Thinking

pure streams the model's thinking where the API returns it: Claude's thinking summaries,
`reasoning_content` on Chat Completions hosts, and reasoning summaries on OpenAI (not every
OpenAI account receives them). `--no-thinking` stops pure from asking for it. `/view` only changes
whether the TUI shows it.

## Model lists

`/model` asks each provider for its models: the current provider's, plus OpenAI's and your own
providers' when their keys are set. The picker groups them by provider. The lists are kept in
`~/.pure/models.json` (keyed by provider and a hash of its base URL, never the URL). While a
provider has settings for **This session only**, lists stay in memory; the workers of a [swarm](subagents.md#swarm-mode) never write the file. `/model` opens at
once with the last run's lists while the providers are asked again in the background. With no saved lists,
it waits for the current provider and then up to 3 seconds for the others; a provider that does not answer
within 15 seconds keeps its saved list, if any. pure adds what the APIs do not report, such as the context window and effort
levels of OpenAI models; the context window feeds the `ctx` share on the status line.

In every mode, pure asks the current provider once per run when a conversation, also a sub-agent's, reaches 16,000
tokens: [compaction](slash-commands.md#compact) needs the context window. Until the answer comes, the last run's list
counts.

Custom providers with `api: "responses"` list every model ID their `/models` endpoint returns.

## Network behaviour

- **Retries.** A request that fails in a way that may pass is sent again, after a short wait that grows each time. A
  line in the transcript says so. On OpenAI and OpenAI-compatible endpoints:

  | What failed | Sent again |
  |---|---|
  | The connection dropped | Up to 10 times, about 40 seconds in all |
  | No response in time (see Stalls) | Twice |
  | A 408, 409, 429 or 5xx response | Up to 10 times, after the time `Retry-After` asks for, if any. Over a minute is not waited for, and a spent quota is not retried |
  | The host refused the connection or was not found | Up to 3 times |
  | The stream broke off, or reported that the server is busy or failed | Up to 10 times |
  | The stream stalled | Twice |

  The retries before and after a response has started count together, so one lasting failure is not retried twice over.
  On Anthropic endpoints, the SDK sends a request that failed before the response again twice, without a line in the
  transcript; a stream that breaks off or stalls is as above. When a stream fails after text has arrived, the whole
  response is asked for again, so its beginning can appear twice.
- **Stalls.** A request that gets nothing back for 60 seconds (OpenAI's own API, which sends something every few
  seconds even while the model reasons) or 120 seconds (any other endpoint) is stopped: no response after it
  was sent, or a pause in the stream. Either way the request is sent again, at most twice. A connection that died
  on the way, often one kept open through a proxy, is the usual cause.
- **Warm start.** In an interactive session pure opens the connection while you type the first prompt.
- **Tool call ids.** pure gives every tool call its own id, so a model that reuses ids cannot mix up
  results.

### Proxies

`HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` are honoured on Node 24 and later. On Node 22.21 or later, run
with `NODE_USE_ENV_PROXY=1`. When a proxy is set but this Node ignores it, a connection error says so.

## Anthropic

pure looks for credentials in this order: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, then the profile
that `ant auth login` saves. When none is found, the start screen says so and `/status` shows
`credentials no`. pure checks only whether a profile exists; it does not read the token file.

### Anthropic-compatible endpoints

Point pure at any endpoint that speaks the Anthropic Messages API:

```sh
export ANTHROPIC_BASE_URL=https://llm.example.com/api   # your provider's Anthropic-compatible URL
export ANTHROPIC_AUTH_TOKEN="<your key>"
pure -m <model>
```

Many such endpoints reject fields that only Anthropic accepts. In compatible mode pure sends only the
standard Messages fields and leaves out thinking, `output_config` (effort), `cache_control`, betas,
fallbacks and eager input streaming. Compatible mode is on when:

1. `--compat` is given, or
2. `PURE_COMPAT=1` is set, or
3. `ANTHROPIC_BASE_URL` is on a host whose own documentation describes an Anthropic-compatible endpoint
   (subdomains included): `api.deepseek.com`, `api.moonshot.cn`, `open.bigmodel.cn`,
   `api.minimaxi.com`, `dashscope.aliyuncs.com`.

`--no-compat` always sends the full request and wins over all three. Any other host, such as a gateway in
front of Anthropic, gets the full request; if it answers 400 about an unknown field, the error suggests
`--compat`. When compatible mode is on, pure says so in one line on stderr, in every mode.

## Errors

| Error | What it means |
|---|---|
| `... 401` or `403` `— check OPENAI_API_KEY` (or the provider's `keyEnv`) | The key was rejected |
| `authentication failed at <host> — ...` | Anthropic credentials were rejected; the host is named so a wrong `ANTHROPIC_BASE_URL` is easy to spot. For your own provider with `"api": "anthropic"` it names the provider and its `keyEnv` |
| `cannot reach <host> ...` | No connection to the Anthropic endpoint, or to your own provider |
| `... — /model lists the models` | The model id does not exist on this provider |
| `the conversation no longer fits <model>'s context window — /new starts over` | The conversation outgrew the model |
| `no answer (nothing for 60 s)` | The request got no response, after the retries; check the network or proxy |
| `the stream stalled (nothing for 60 s)` | The provider stopped sending midway, after the retries; try again |

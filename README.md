# Pure Agent

[pure-agent.dev](https://pure-agent.dev/)

## CLI

```
pure                 interactive session
pure "<task>"        run one task and exit
pure --json "<task>" events as NDJSON
pure --rpc           stdio JSON-lines protocol
```

`pure --help` lists the options. In an interactive session, type `/` to see the commands; the list narrows as you
type, Tab completes, and Esc or Enter closes it. Without a terminal that can move the cursor, Tab completes and a
second Tab lists the matches.

| Command | |
|---|---|
| `/help` | list the commands |
| `/model [id]` | list the provider's models (grouped by family, newest first where dated, with context window and effort levels or "no reasoning"), or switch: `/model <id>`, or `/model <provider>/<id>` to change provider too; the conversation is kept |
| `/effort [level]` | show the effort, or set it: `low`, `medium`, `high`, `xhigh`, `max` |
| `/tools` | list the tools the agent can use |
| `/status` | provider (and why it was chosen), model, effort, cwd, tools, approval mode; for Anthropic the base URL if set and whether credentials are set, for others the endpoint's variable |
| `/reset` | clear the conversation |
| `/exit`, `/quit` | quit |

An unknown `/word` is not sent to the model: pure names the closest command instead. To send text that starts with
a slash, double the slash: `//model` sends `/model`. Text starting with `/ ` or a path such as `/src/app.ts` goes to
the model as typed.
Ctrl+C interrupts a running task, and at the prompt it quits.

The start screen is printed once, with the session info to the right of some ASCII art: the 67x45 portrait from 52
rows and 110 columns, a `pure` wordmark from 24 rows and 70 columns, and one header line below that.
`PURE_BANNER=full` shows the portrait whenever the window is 110 columns wide; `PURE_BANNER=off` (or
`PURE_NO_BANNER=1`) keeps to one line. `pure --banner` prints the portrait on its own. `NO_COLOR` turns the shading
off.

### Providers

pure speaks three model APIs:

| Provider | API | Credentials | Default model |
|---|---|---|---|
| `anthropic` | Anthropic Messages | see below | `claude-opus-5-5` |
| `ark` | Chat Completions (Volcengine Ark, and gateways in front of it) | `ARK_API_KEY` (or `VOLCENGINE_API_KEY`); `ARK_BASE_URL` for a gateway, else Volcengine's endpoint | `deepseek-v4-pro` |
| `openai` | OpenAI Responses | `OPENAI_API_KEY`, optional `OPENAI_BASE_URL` | `gpt-6.2-astra` |
| `openai-compatible` | Chat Completions on any compatible host (DeepSeek, Kimi, GLM, Qwen, vLLM, Ollama) | `OPENAI_BASE_URL`, `OPENAI_API_KEY` | none: pass `-m` |

Choose with `--provider <name>` (`-P`), or put the provider in front of the model: `-m openai/gpt-6.2-sol`,
`-m ark/kimi-k3`. Only a provider name counts as a prefix, so gateway ids such as `ark/volcengine/glm-5.4` keep
their slashes. Flags win over the environment (`PURE_PROVIDER`, and `PURE_MODEL`, which may carry a prefix too; without
one, `PURE_MODEL` is for the provider the environment picks, not for a different `--provider`). With no choice, the
credentials decide: Anthropic's if set, else Ark when `ARK_API_KEY` is set, else OpenAI. The start screen and `/status` show the provider and model; the Ark endpoint is shown as
`$ARK_BASE_URL`, never as the URL.

Effort maps to each API's own setting: `reasoning_effort` on Chat Completions (Ark takes all five levels; a host that
rejects the field is asked again without it) and `reasoning.effort` on Responses (a model that rejects a level is
asked again with the nearest level it lists). Thinking streams where the API returns it: `reasoning_content` on Ark,
reasoning summaries on OpenAI (which not every account gets). Tool calls get pure's own ids, so a model that reuses
ids can't mix up results. Failed connects, 429 and 5xx are retried up to three times before anything streams, with a
line saying so. `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` are honoured on Node 24 and later; on older Node, run
with `NODE_USE_ENV_PROXY=1` (Node 22.21 and later).

### Anthropic credentials

pure uses `ANTHROPIC_API_KEY`, then `ANTHROPIC_AUTH_TOKEN`, then the profile `ant auth login` saves. When none is
set, the start screen says so and `/status` shows `credentials no`.

### Other Anthropic-compatible endpoints

Point pure at any endpoint that speaks the Anthropic Messages API:

```sh
export ANTHROPIC_BASE_URL=https://llm.example.com/api   # your provider's Anthropic-compatible URL
export ANTHROPIC_AUTH_TOKEN=...                          # the key your provider gave you
pure -m <model>                                          # or set PURE_MODEL / ANTHROPIC_MODEL
```

In PowerShell, use `$env:ANTHROPIC_BASE_URL = "..."` instead of `export`.

Many such endpoints reject fields only Anthropic accepts. In compatible mode pure sends only the standard Messages
fields and leaves out adaptive thinking, effort (`output_config`), prompt caching, betas and server-side fallbacks.
Turn it on with `--compat` or `PURE_COMPAT=1`. It is on by itself for the hosts below, whose own docs describe an
Anthropic-compatible endpoint (subdomains included): `volces.com` (Volcengine Ark), `api.deepseek.com`,
`api.moonshot.cn`, `open.bigmodel.cn` (Zhipu), `api.minimaxi.com` and `dashscope.aliyuncs.com`. Any other host, such
as a gateway or proxy in front of Anthropic, gets the full request; if it answers 400 about an unknown field, the
error suggests `--compat`. `--no-compat` always sends the full request. When compatible mode is on, pure says so in
one line on stderr, in every mode.

Errors name the endpoint's host, so a wrong URL is easy to spot. The model is `-m`, else `PURE_MODEL`, else
`ANTHROPIC_MODEL`, else the default; `opus`, `sonnet`, `haiku` and `fable` stand for the current Claude models.

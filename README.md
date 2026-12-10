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
| `/model [id]` | show the model, or switch it for the next task (the conversation is kept) |
| `/effort [level]` | show the effort, or set it: `low`, `medium`, `high`, `xhigh`, `max` |
| `/tools` | list the tools the agent can use |
| `/status` | model, effort, cwd, tools, approval mode, base URL if set, and whether credentials are set (yes/no) |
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

### Credentials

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

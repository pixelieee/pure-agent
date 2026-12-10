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

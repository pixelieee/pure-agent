# Sub-agents

The model can hand a self-contained task to a sub-agent with the `agent` tool. A sub-agent starts with an
empty context, works with its own tools, and returns only its final answer, so a long search or a side
task doesn't fill the main conversation.

## Agents

| Agent | Tools | Use |
|---|---|---|
| `explore` | `read`, `ls`, `glob`, `grep` | Find where something is or how it works. It can't edit or run commands, and it gets no instruction files or skills. Several run at once |
| `general` | The same as the main agent | A self-contained task. One runs at a time |

Your own agents are Markdown files in `.agents/agents/` (from the working directory up to the repository root),
`~/.pure/agents/` or `~/.agents/agents/`:

```markdown
---
name: reviewer
description: Reviews a change for bugs and missing tests; read-only.
tools: read, grep, glob
---
Review the change described in the task. List problems by severity, with file and line.
```

| Key | Meaning |
|---|---|
| `name` | Lowercase letters, digits, `-` and `_`; the file name otherwise |
| `description` | Required: what the model reads to choose it |
| `tools` | Comma-separated tool names; the main agent's tools when left out. An agent whose tools only read runs in parallel with others |

The text after the frontmatter is added to the agent's system prompt. Any other key is not supported: the
file is skipped with a warning, rather than run without it. A name that is taken is skipped too.

## Limits

- Sub-agents can't start their own (depth 1).
- At most 4 run at once; more wait for a slot.
- A sub-agent uses the main agent's model and turn limit.
- An answer over 32,000 characters is cut to its end, with a marker.
- A sub-agent that stops before it finishes (an interrupt, the turn limit) returns an error with the reason
  and its last text, never a quiet partial answer.

## Approvals, hooks and usage

What a sub-agent does is approved the same way as the main agent's work: the same mode, `--allow` and
prompts. Your hooks run for its tool calls too, with `agent_id` set to its path (for example
`agent/explore#2`). Its tokens are added to the task's usage. In `--json` and `--rpc`, its events carry its
path in `agent`, between `subagent_start` and `subagent_end`.

`--tools` and the `core` [preset](configuration.md#presets) turn sub-agents off (the `agent` tool is only added to the default tools of the `code` preset).

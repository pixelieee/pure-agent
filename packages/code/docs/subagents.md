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
| `model` | The model it runs on, with its provider: `openai/gpt-6.3-astra`, or one of [your own providers](providers-and-models.md#your-own-providers). The main agent's when left out. Only in your own files |
| `effort` | Its [effort](providers-and-models.md#effort). The main agent's when left out. Only in your own files |

The text after the frontmatter is added to the agent's system prompt. Agent files use the same frontmatter parser as [skills](skills.md#frontmatter), so quoted values, `#` comments, block scalars and indented continuation lines work on any key — including `tools` (comma-separated names may wrap onto indented lines, while a YAML `-` list is skipped with a warning). Any other key is not supported: the
file is skipped with a warning, rather than run without it. A name that is taken is skipped too.

`model` and `effort` hold for a [swarm's](#swarm-mode) worker with this role too. An agent whose model can't be used (its
provider is not there, or has no key) is not started on another one: the call is an error that names the agent and says why.
Each start uses the provider as it is set up at that moment. Once the provider's [model list](providers-and-models.md#model-lists)
is there, the agent gets the nearest effort that its model takes, and compaction goes by the model's window; without
the list, as in most one-shot runs for a provider other than the session's, the effort is sent as it is written.

For the built-in agents, and for your own without touching their files, the same goes into `agents` in
[`~/.pure/config.json`](configuration.md), by name; it wins over the file:

```json
{ "agents": { "explore": { "model": "openai/gpt-6.3-astra", "effort": "low" }, "general": { "effort": "medium" } } }
```

A client of `--rpc` can [show and change](json-and-rpc.md#requests) all of this: `agents`, `set_agent`, `save_agent` and
`remove_agent`. A task goes by the agents that it began with: one that has changed starts as it is now, but when another
file has its name since, the call is an error until the next task. A swarm's worker keeps its role in the same way, for as long as it is there.

In a project's `.agents/agents/` both keys are ignored with a warning, and the agent runs on the main agent's model: a
repository does not choose which provider gets your work, or what it costs. `agents` in a project's `.pure/config.json` is
ignored too, and yours says nothing about a project's agent: when it has the name of one of yours, a warning says so.

## Limits

- Sub-agents can't start their own (depth 1).
- At most 4 run at once; more wait for a slot.
- A sub-agent uses the main agent's turn limit, and its model unless the agent has its own.
- An answer over 32,000 characters is cut to its end, with a marker.
- A sub-agent that stops before it finishes (an interrupt, the turn limit) returns an error with the reason
  and its last text, never a quiet partial answer.

## Approvals, hooks and usage

What a sub-agent does is approved the same way as the main agent's work: the same mode, `--allow` and
prompts. Your hooks run for its tool calls too, with `agent_id` set to its path (for example
`agent/explore#2`). Its tokens are added to the task's usage. In `--json` and `--rpc`, its events carry its
path in `agent`, between `subagent_start` and `subagent_end`.

`--tools` and the `core` [preset](configuration.md#presets) turn sub-agents off (the `agent` tool is only added to the default tools of the `code` preset).

## Swarm mode

In swarm mode the main agent leads and gives parts of the task to workers that run beside it. You turn it on, with
`/swarm <task>` or `pure --swarm "<task>"`, or as a client of `--rpc` with
[`set`](json-and-rpc.md#requests); the model never does. While it is off, the model knows of it: asked for a swarm, it does the
task with sub-agents and says how to turn swarm mode on.

```
pure --swarm -y "fix the failing tests, one worker per module"
```

The lead's `agent` tool then starts a worker and returns at once, and it gets three more tools:

| Tool | What it does |
|---|---|
| `agent` | Start a named worker on a task, as `general` (the default), `explore` or one of your own agents |
| `send` | Write to a worker. A busy one reads it at its next step; a finished one goes on from its earlier work |
| `stop` | Stop a worker's task |
| `report` | Read all of a worker's last message in a task, also an earlier one, when the notice had only part of it |

- **Workers are processes.** Each is a `pure` of its own, on the session's model and effort unless its role has its own, with its own saved
  conversation in `<session>.swarm/` beside the session's log. In a later session on the same conversation
  (`pure -c --swarm`), the lead is told how far each came and can still write to them (with `--session <file>`, those whose start is in that file); without `--swarm` it is told that swarm mode is off. With
  `--no-session`, or `--rpc` without `--save`, the workers' conversations are in a temporary folder, removed at the end;
  when pure is killed, the folder stays. A worker does not start when that folder, or a file of the worker in it, is a link.
- **Workers can build on each other.** The lead names in `after` the workers whose work a new one needs. It is accepted at once,
  waits, and starts by itself when all of them have finished. Its task then begins with what each of them said last (of a message over 16,000 characters the start and the end, and about 60,000 characters of all of them)
  and the files they changed, and the lead is not woken for a report that a waiting worker gets. When one of them fails, is stopped or comes to a
  limit, those that wait for it do not start, and the lead is told. One that goes on after a limit with a message it had not read counts by how that ends if the message is the lead's; with yours alone its task stays unfinished until the lead writes to it. A worker that got more to do while another waits for it hands over
  all of its tasks since then, the oldest only as far as there is room. A finished worker whose next message still waits for room can be stopped too: that message is dropped, and its earlier work stands.
- **Workers know their team.** Each is told who else works beside it, on what, and who builds on its work; it is asked to stay with
  its own files and to end with a short message: the result, the files, the checks, what is open.
- **Results come to the lead.** A worker's last message reaches it as a notice, with the files the worker changed. Of a message over
  6,000 characters it gets the start and the end, and `report` reads the rest. The lead's task stays open while a
  worker is busy or waits to start. A message you send while the lead only waits reaches it at once.
- **Approvals come to you**, marked with the worker's name, under the same mode, `--allow` and "always" answers as
  the lead's own calls. Those MCP calls of a worker that ask, ask each time: "always" is not offered for them and does not cover them, as a
  worker starts the MCP servers itself. (With `--plain`, `a` allows a whole permission, as `--allow` does: then these run too.) Without a terminal, what `--allow` doesn't cover is denied.
- **You see what each worker does** under the status line: its command or file, for how long, its turns and tokens; or what it waits for. The lead is told
  when nothing came from a worker for 5 minutes, and can stop it.
- **You can step in with one worker**: `/swarm tell <name> <message>` and `/swarm stop <name>`.
- **When the lead's task ends, its workers stop**, also by an interrupt, a limit or an error, and if pure itself is
  killed. What they changed stays, and so do their conversations. A worker that has not stopped after 8 seconds is
  killed; its conversation is kept, and a call that was still running stands in it as failed, with a note that it may have run.
- **Hooks run in workers too.** For hooks a worker's task is a session of its own: `SessionStart`, `UserPromptSubmit`,
  `Stop` and `SessionEnd` run for each. `UserPromptSubmit` also runs for a message to a worker, when the worker takes it. One that
  it had not taken when it ended or was stopped, and does not go on with, goes back to you if it is yours; the lead does not get it. Of one that a hook
  refused, the lead hears whose it was, not what it said. What you add to a worker that waits to start is part of its task: a hook that refuses the task refuses it too.
- **Workers share your directory.** The lead is told to give workers that edit at the same time different files, or
  a worktree of their own; nothing enforces it. Two that `edit` one file do so one after the other, so neither change is lost; a `write`
  replaces the whole file, and a shell command waits for nobody.
- **A worker can have a worktree of its own**, see [below](#a-worktree-for-a-worker).

| Limit | Value |
|---|---|
| Busy workers | 4; one more waits for room and starts by itself. `swarm.workers` in [the settings](configuration.md) |
| Waiting workers | 16; one more that would have to wait is refused |
| Tokens of all workers in a conversation | None unless you set `swarm.tokens`. Counts input not read from the cache, and output; at the limit, workers stop and no more start. Needs a provider that reports token usage |
| Failures in a row | After 3, a worker is not started again |
| Depth | Workers can't start sub-agents or ask you questions |

When the task ends, a table lists each worker's turns and tokens (`/swarm` shows it any time). A worker connects to
your MCP servers itself. Its tools don't include `ask_user`.

### A worktree for a worker

In a git repository the lead can start a worker with `worktree: true`, or you ask for it: "give each worker its own worktree". The
worker then works in a [git worktree](https://git-scm.com/docs/git-worktree), a second copy of the files of the same repository. Use it for
parts that touch the same files. What the copy lacks has its price, so it is not the default.

| | |
|---|---|
| Where | `~/.pure/worktrees/<repository>-<worker>-<id>`. No branch is made, and nothing is added to your directory |
| What is in it | Your last commit. Not in it: changes you have not committed, and files git ignores, such as `node_modules` or `.env`. The worker installs what it needs |
| What comes back | Nothing by itself. The worker's notice says where its worktree is, how many commits it has since, and how many paths are not committed or ignored by git. It also names the branch that the worker is on, commits that its HEAD was moved away from, as by a rebase that left one out, and a new stash entry. The lead merges them, with your approval as for any command. When you are asked to approve an edit, the diff is against the file in the worktree |
| For a worker that builds on it | It is told where the work is. It has it in its own directory only once the lead has merged it |
| When it goes | When the swarm ends (pure exits, a new conversation, `/swarm off`), if your last commit has all of its commits, or the same changes to the letter, and nothing in it is uncommitted. Files that git ignores go with it. Otherwise it stays, and pure names it. A link in it, or a program that uses it, can keep the folder there without any work in it: pure says so. So does one that you lock with `git worktree lock`. A worker that gets another task later has it made again, from the commit that is the last one then |
| To remove one yourself | `git worktree remove --force --force <folder>`, in your repository. The second `--force` is for one that is locked: pure locks it while the worker is at work |
| With another `PURE_HOME` | A worker from before does not go on: its worktree is in the other folder |

The worker reads the project's `AGENTS.md`, skills, hooks and MCP servers in its worktree, as they were committed. It runs the hooks and
servers that run for you. It does not start when `.pure/config.json`, or the script of a hook that runs, is not in the last commit as you
have it, apart from line ends: a hook that guards something would be missing. That is looked at before each of its tasks. Hooks run in the
worktree, and `PURE_PROJECT_DIR` names it. A hook that needs a file which git ignores, such as a package in `node_modules`, fails there until
the worker has installed it; one that guards something needs [`"onFailure": "block"`](hooks.md): without it, the call that the guard would refuse goes ahead.

git runs no hooks of the repository while pure makes the worktree. There is none for a repository whose own git settings (`.git/config`)
name a program for git to run, such as a filter, a hook or a transfer program of Git LFS, or have an `includeIf`. Your own settings hold.
Files in Git LFS are pointers in the worktree: `git lfs pull` there gets them.

Branches, the stash and git's settings are the project's own: what a command in the worktree changes there holds for your project. pure does not
look into a submodule: a worktree with one that was set up stays. A change to a file that the worker told git to take as unchanged
(`git update-index --assume-unchanged`) is not seen, and goes with the worktree.

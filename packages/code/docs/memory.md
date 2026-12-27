# Memory

Memory is what you want pure to know in later conversations: facts and preferences, such as "the staging server is
on port 4000" or "answers in short sentences, please". It is two files that you write; pure only reads them.

| File | For |
|---|---|
| `~/.pure/memory.md` | All projects |
| `~/.pure/projects/<project>/memory.md` | One project |

`/memory` shows both paths, whether or not the files exist yet, with their sizes. Make or edit them in any editor, one fact
or preference per line. They lie in your own folder, never in the repository. Don't put keys or
passwords in them: their text goes to the model's provider, and stands in the saved [sessions](sessions.md) and in the
output of `--json`, also when you give those to somebody.

A project is a repository, whatever folder of it pure runs in, and its git worktrees share one file. Outside a
repository, or when the repository holds your home directory, it is the working directory. `<project>` is the
folder's name and a short hash of its path, as for [sessions](sessions.md); a repository that is moved gets a new one.

## Memory or instruction files

Rules for how to work belong in [`AGENTS.md`](instructions.md): the model is told to follow them, and a project's are shared
with everybody who works on it. Memory is given as notes from earlier that may be out of date, not as orders. What you
say now and the instruction files come before it.

## What the model gets

The files are read when the conversation's first task starts, and follow the instruction files in the system
prompt ([the exact text](what-pure-sends.md#memory)). They stay as they were there, so the provider's prompt cache keeps
working. An edit reaches the model at the start of your next task, as a note in that message. Sub-agents get memory when they
get the instruction files; `explore` gets neither.

The model gets at most 4 KiB (4,096 bytes) of each file: the whole lines from the start that fit. What is over is
left out, and pure says so when it starts and in `/memory`; the model is told too. `/status` names the files that the
conversation goes by. A file that is over 1 MiB, is not in
UTF-8, or is a link to somewhere outside `~/.pure` is not used, and pure says why.

## Turning it off

`"memory": false` in `~/.pure/config.json` turns it off. A project's settings can't change that.
`--no-context-files` leaves out memory together with the instruction files, for one run. The `core`
[preset](configuration.md#presets) has no memory.

This counts for new conversations. One that began with memory, and that you go on with (`-c`, `/resume`), keeps it in its system
prompt, with the setting at most until it is [compacted](slash-commands.md#compact).

An `--rpc` client reads both files with [`memory`](json-and-rpc.md#requests).

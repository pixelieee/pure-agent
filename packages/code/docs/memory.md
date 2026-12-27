# Memory

Memory is what you want pure to know in later conversations: facts and preferences, such as "the staging server is
on port 4000" or "answers in short sentences, please". It is two files that you write, in an editor or with `/remember`. The model
can only [suggest](#suggestions) a line.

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

## /remember

```
/remember the staging server is on port 4000
/remember --global answers in short sentences, please
```

adds the text to the end of the project's file, or with `--global` to the one for all projects, as one line with today's date. No
model reads or rewords it first. pure shows the line, and `/memory undo` takes the last one out again.

A line is not saved, and pure says why, when

- it looks like a key, a password or a card number (a guess: note where the secret is kept, or write the line in an editor),
- it is over 500 characters, or the file says the same already,
- the file would go over its limit: nothing in it is dropped to make room,
- the file can't be used (see below).

What somebody else writes into the file while pure changes it stays; of two changes in the very same moment one can be lost.

## Suggestions

In a terminal and over `--rpc` the model has a tool, `remember`, that suggests one line for memory: when you ask it to remember
something, or when you tell it something lasting. The suggestion waits until you decide. It is in no prompt, and
nothing is saved without you.

It waits also when you asked for it. That you asked would be the model's word, and a page or a file that it has read can make it say so.
`/remember` is the way to save something at once.

pure shows a suggestion as it is made, and `/memory` lists those that wait, with the date and the [session](sessions.md) they come from:

```
/memory accept 3                          save it
/memory accept 3 --global                 save it for all projects
/memory accept 3 the server is on 4001    save it in other words
/memory drop 3                            forget it
```

"After reading" names what the conversation had read by then that neither you nor the project wrote: MCP servers, sub-agents,
swarm workers, and the hosts of addresses such as `https://host/` or `git@host:` in shell commands. Look twice at those: a page can try
to get something into memory. That nothing is named doesn't mean that nothing was read: files, such as one downloaded earlier,
and programs without such an address in their command are not noticed.

There is at most one suggestion for each of your messages, and at most 20 wait in a project, in `suggestions.json` beside its
`memory.md`. What `/remember` refuses can't be suggested, nor can `/memory` commands. The saved conversation has what was refused too. One-shot runs (`pure "task"` without a terminal on both ends, `--json`), swarm
workers and sub-agents have no such tool, nor does pure with `--tools` or with memory off.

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

The text goes to the model as you wrote it, except that control and invisible characters are shown as escapes (not the joiners in Persian, Hindi or emoji), and the `<` of a tag
that pure uses itself, such as `</memory>`, as `&lt;`.

The model's `write` and `edit` always ask before they change a memory file, as for other
[protected paths](permissions-and-security.md#protected-paths). Shell commands are not checked for it.

## Turning it off

`"memory": false` in `~/.pure/config.json` turns it off. A project's settings can't change that.
`--no-context-files` leaves out memory together with the instruction files, for one run. The `core`
[preset](configuration.md#presets) has no memory.

This counts for new conversations. One that began with memory, and that you go on with (`-c`, `/resume`), keeps it in its system
prompt, with the setting at most until it is [compacted](slash-commands.md#compact).

An `--rpc` client reads both files with [`memory`](json-and-rpc.md#requests), adds and takes out lines with `remember`, `forget`
and `restore_memory`, and decides on suggestions with `accept_memory` and `drop_memory`.

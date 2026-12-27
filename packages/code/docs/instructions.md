# Instruction files

`AGENTS.md` is where a project tells coding agents how to work in it: how to build and test, the conventions,
what not to touch. pure reads these files when a conversation starts and gives them to the model with the
system prompt.

## Which files

| File | Read |
|---|---|
| `~/.pure/AGENTS.md`, else `~/.agents/AGENTS.md` | Your own rules, in every project |
| `AGENTS.md` in the working directory and each directory above it, up to the repository root | The project's rules |
| `CLAUDE.md` in one of those directories | Only when that directory has no `AGENTS.md` |

The repository root is the nearest directory above the working directory that holds `.git`. Outside a
repository, or when the root found is your home directory or above it, only the working directory's file is
read. Files below the working directory are not read. An empty file counts as absent. A file that links
outside the repository is not read.

The model gets your file first, then the project's from the root down to the working directory, with the
rule that a deeper file wins over a shallower one and your direct requests win over all of them.

## Size

All files together get 32 KiB. The deepest file is filled first, then toward the root, then yours. A file
that does not fit is named to the model instead, so it can read it when it matters; when the deepest file
alone is over, it is cut at a line and marked. Files over 1 MiB are never read whole.

## During a conversation

The files are read once, when the conversation's first task starts, and stay as they were in the system
prompt, so the provider's prompt cache keeps working. When you or the model edit one, the new text reaches
the model at the start of your next task, as a note in that message; a deleted file is said to no longer
apply. `-c` and `/resume` continue with the files as they were, then add what changed since.

`/status` lists the files in use, and `instructions` of [`--rpc`](json-and-rpc.md#requests) those of the next task. `--no-context-files` reads none.

Facts and preferences of your own, which are no rules, go into [memory](memory.md).

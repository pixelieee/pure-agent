# Skills

A skill is a directory with a `SKILL.md`: instructions for one kind of task, and any scripts or references
they use. The format is the [Agent Skills](https://agentskills.io) one, shared by most coding agents. The model
sees each skill's name and description, and loads a skill's instructions when a task calls for it.

```markdown
---
name: release-notes
description: Use when asked to write release notes or a changelog entry.
---
Start with the version and date, then one bullet per change, user-facing changes first.
```

## Where skills come from

| Directory | Whose |
|---|---|
| `.agents/skills` in the working directory and each directory above it, up to the repository root | The project's |
| `~/.pure/skills`, `~/.agents/skills` | Yours, in every project |
| The `skills.paths` setting, e.g. `{ "skills": { "paths": ["~/.claude/skills"] } }` | Directories you add; a project's settings can add directories of its repository, which come after yours |

Each directory is searched for `SKILL.md` up to 6 levels deep, skipping dot-directories and `node_modules`;
a directory holding a `SKILL.md` is one skill. When two skills share a name, the nearer one wins: the
working directory's over the root's, the project's over yours. Skills are found when pure starts;
`/skills reload` looks again. A skill's text is read when it is loaded, so an edit applies at once.

To leave a skill out, name it in your `~/.pure/config.json`: `{ "skills": { "disabled": ["release-notes"] } }`. `/skills` still
lists it, as `off`. This works for a project's skill too, and a project's settings can't do it.

## Frontmatter

| Key | Meaning |
|---|---|
| `name` | Required in practice; the directory's name otherwise. At most 64 characters, no spaces |
| `description` | Required: when to use the skill. The model decides by it. Cut to 1,024 characters in the listing, ending in `…` |
| `disable-model-invocation: true` | Only you can run it, with `/skill:name` |
| `user-invocable: false` | Only the model can load it |
| `license`, `compatibility`, `metadata` | Accepted and not used |
| `allowed-tools` | Not honoured: a skill never changes what is approved. `/skills` says so |

Any other key is reported by `/skills`. A skill without a description is skipped, with a note. `disable-model-invocation` and `user-invocable` take `true`/`false`, `yes`/`no` or `on`/`off` (case-insensitive); any other value (such as `1`, `y`, `null` or nothing) skips the skill with a warning.

Frontmatter sits between leading `---` lines (with no trailing spaces on the opening `---`) and supports top-level `key: value` pairs, double-quoted strings (JSON escapes, falling back to `\"` and `\n` for escapes JSON does not recognise), single-quoted strings (`''` for `'`), indented multiline values, `>`/`|` block scalars, and `#` comments outside quotes. After an empty inline value, indented `-` list items and simple unquoted keys (letters, digits, `_`, `-` followed by `:`) are skipped as nested structures (such as `metadata`); other indented lines (such as quoted or dotted keys) are treated as multiline text.

## How the model uses them

The names and descriptions are listed at the end of the system prompt when a conversation starts, within
2,000 tokens (8,000 characters). When they don't all fit, every name is still listed, and descriptions are
left out whole from the end. The model loads a skill with the `skill` tool, which returns its instructions,
its directory and the first files in it; the model reads the rest with `read`.

A skill added, changed or removed by `/skills reload` is announced to the model before its next turn. The
listing itself stays as it was until `/new`, so the provider's prompt cache keeps working.

## Running one yourself

`/skill:name what for` sends your message with the skill's instructions attached. The menu that opens at `/` offers the skills
you can run, by any part of their name. `/skills` lists them all. While a task runs it goes to that task, or waits for its end,
as any other message does ([keys](keybindings.md)).

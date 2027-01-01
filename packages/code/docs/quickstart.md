# Quickstart

## Requirements

- Node.js 20 or later. Proxy variables (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`) work out of the box on
  Node 24 and later; see [Providers and models](providers-and-models.md#proxies).
- An API key for one provider: OpenAI, Anthropic, or any host that speaks the OpenAI Chat
  Completions API.
- `git`, optional: the `@` file list uses `git ls-files` when the directory is a git work tree.

## Install

```sh
npm install -g https://github.com/pixelieee/pure-agent/releases/latest/download/pure.tgz
pure --help
```

This is the latest [release](https://github.com/pixelieee/pure-agent/releases), one file with everything it
needs. For a given version, replace `latest/download` with `download/v0.1.0` (the tag).

## Build from source

To run the latest code instead, build it from the repository:

```sh
git clone https://github.com/pixelieee/pure-agent.git
cd pure-agent
npm ci --ignore-scripts
npm run build
node packages/code/dist/main.js --help
```

The command is then `packages/code/dist/main.js`. To call it as `pure`, add an alias or a small wrapper
script on your `PATH`:

```sh
alias pure="node $PWD/packages/code/dist/main.js"          # bash, zsh
```

```powershell
function pure { node "$PWD\packages\code\dist\main.js" @args }   # PowerShell profile; use the full path
```

The rest of these pages write `pure`.

## Set a key

Set the variable for the provider you use. pure reads it from the environment.

| Provider | Variable |
|---|---|
| OpenAI | `OPENAI_API_KEY` |
| Anthropic | `ANTHROPIC_API_KEY`, or a profile from `ant auth login` |

```sh
export OPENAI_API_KEY="<your key>"          # bash, zsh: put it in ~/.bashrc or ~/.zshrc
```

```powershell
setx OPENAI_API_KEY "<your key>"            # Windows: for your account; open a new terminal after
```

With several keys set and no provider chosen, pure picks Anthropic first, then OpenAI. Pick one with
`--provider` or `PURE_PROVIDER`; see [Providers and models](providers-and-models.md).

### No key yet

Start `pure` with no key set and it opens a short setup instead of the prompt. So it does when the provider that you have chosen
[can't be used](providers-and-models.md#when-the-chosen-provider-cant-be-used), and says why. Until you choose, pure asks no provider for anything:

1. Choose how to reach a model: a provider that is in your settings, a [provider of your own](providers-and-models.md#your-own-providers) by the API
   format it speaks, or an official API key of OpenAI or Anthropic. For one of your own a form asks for its URL and key.
2. For an official API, choose how pure gets the key:
   - **I'll set it myself** (recommended): pure prints the command for your platform and quits.
   - **Paste it now, for this session only**: kept in memory, nothing written to disk.
   - **Paste it now and save it**: written to `~/.pure/credentials.json`, readable only by you (mode 0600
     on Linux and macOS; on Windows the file is in your user profile).
3. Pick the default model. pure saves the provider and model to `~/.pure/config.json`, unless the key is for this
   session only.

A variable in the environment always wins over a saved key. A key saved together with an endpoint is used only with it.

## First session

Run `pure` in the project you want to work on:

```sh
cd my-project
pure
```

The start screen shows the model and the working directory. Type a request and press Enter:

```
❯ add a --verbose flag to the CLI and a test for it
```

pure streams its answer and shows each tool call as a card. Before it edits a file or runs a command it
asks:

```
Run this command?
  $ npm test

❯ 1. Yes
  2. Yes, always for 'npm test …' this session
  3. No, tell pure why
```

Press `y`, `a` or `n` (or `1`, `2`, `3`). Press `?` on an empty input for the key list, and `/` for the
commands. Ctrl+C twice, `/exit` or Ctrl+D on an empty input quits. pure prints how to come back:

```
resume with: pure -c
```

## One task from the shell

Pass the task as an argument. pure runs it, prints the result and exits:

```sh
pure "explain what src/index.ts exports"
cat task.md | pure
```

In a terminal, the answer streams as in a chat. When stdout is a pipe or a file, it gets only the final answer
(`pure "summarize CHANGES.md" > summary.txt`), and the progress goes to stderr. Errors always go to stderr.

With no task argument (or with `-`), pure reads the task from stdin when stdin is not a terminal. With both,
the piped input follows the task in a `<stdin>` block: `git diff | pure "review this"`. pure reads stdin to its
end, so a program that starts pure and leaves stdin open should close it. Stdin over 10 MB is refused (exit 2).

`--append-system-prompt "…"` (or `@file`, repeatable) adds your text to the end of the system prompt, after
AGENTS.md and the skills; `-s/--system-prompt` replaces pure's own prompt instead.

Without a terminal to ask in, edits and commands are denied unless you allow
them; the model is told nobody could approve them, and goes on without:

```sh
pure --allow write "fix the typo in README.md"
pure --yes "run the tests and fix what fails"      # writes and commands, no questions
```

`--json-schema '<schema>'` (or `@file`) asks for the answer as JSON in that shape: stdout then holds the JSON
alone, on one line. The schema must describe an object and use only `type`, `properties`, `required`,
`additionalProperties`, `items`, `minItems`, `maxItems`, `enum`, `const`, `anyOf`, `minimum` and `maximum`
(plus annotations such as `description`); pure refuses others rather than check them in part. The model
returns it through a `structured_output` tool; an invalid answer goes back to it to fix, twice at most,
and without a valid one pure exits 1.

A task has no limit by default. In a script set one, `--max-turns 50` or `--timeout 30m`: a one-shot task tells the model of it.
At the limit it gets one last turn without tools to say what it did and what remains; that is the answer, and
pure exits 3. With `--swarm`, workers that are still busy are stopped before that turn, up to 10 seconds earlier (a quarter of
a `--timeout` under 40 seconds), and report to it; the answer says so when one has not stopped by then.

Exit status: `0` finished; `1` failed, or stopped by a refusal, `max_tokens` or a hook; `2` bad arguments; `3` stopped at
`--max-turns` or `--timeout`, with what it got done (`pure -c` goes on); `75` a failure that may go away if you try again later
(rate limit, overload, a server error, a dropped connection), after pure's own retries; `130` interrupted
(Ctrl+C); `143` stopped by SIGTERM (the session is saved first).

## Next

- [Using the TUI](usage.md) for the interactive session in depth.
- [Key bindings](keybindings.md) for queueing, steering and interrupting a running task.
- [Permissions and security](permissions-and-security.md) before you use `--yes`.

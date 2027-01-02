# Security policy

## Reporting a vulnerability

Report vulnerabilities privately, through GitHub's private vulnerability reporting: on this repository,
open **Security**, then **Report a vulnerability**. Do not open a public issue, pull request or discussion
for a vulnerability.

Include:

- what an attacker can do, and what they need (a malicious repository, model output, a local account, ...);
- the version or commit, your operating system and terminal, and the provider if it matters;
- steps to reproduce, ideally a small repository or a command line;
- whether the issue is already public.

Never include real API keys, tokens or personal data in a report. Use placeholders.

The maintainer acknowledges the report, keeps you informed, and credits you in the fix unless you prefer
otherwise. Fixes land on `main` and are listed in the affected package's `CHANGELOG.md`.

## Supported versions

Pure Agent is at 0.x and not yet released to npm. Only the latest `main` receives fixes.

## Scope

In scope: anything that lets a model, a repository or another program do more than the user allowed.

| Area | Examples |
|---|---|
| Executor | A file tool reading or writing outside the working directory (paths, symlinks, junctions, dangling links); a command that outlives an interrupt or timeout |
| Permissions | A `write` or `exec` call that runs without approval in `ask` or `plan` mode, other than the commands that `plan` is documented to run; an "always" rule that allows more than it shows; a sub-agent that escapes its caller's gate; an RPC approval that is taken from anything but a literal `true` |
| Secrets | A key or token reaching the model, a shell command, the session log, the terminal or an error message, other than through `--pass-env`; credentials files with wider permissions than documented |
| Terminal | Model or tool output that moves the cursor, changes the title, writes the clipboard, or draws a fake approval prompt |
| Settings | A project's `.pure/config.json` or other repository content that changes what runs without asking beyond what the documentation describes |
| Supply chain | Unpinned GitHub Actions or Docker images, unexpected install scripts or dependencies |

Out of scope:

- What an approved command does. Shell commands are not sandboxed; see
  [Permissions and security](packages/code/docs/permissions-and-security.md).
- Actions the user allowed with `--allow`, `--yes`, `auto` mode or an "always" answer.
- A command that goes looking for secrets the scrubbing hides from casual output (for example
  `/proc/$PPID/environ`). The scrubbing prevents accidental leaks; it is documented as not a boundary.
- Prompt injection that makes a model ask for a call, as long as the call still goes through the
  approval the user configured.
- Vulnerabilities in model providers or their APIs.

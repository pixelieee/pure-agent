# Review instructions

Read from `main`, never from the pull request under review.

## What Important means here

Wrong behaviour a user or embedder would hit, data loss, a leaked secret, a broken Windows path, or anything that
changes the event log format or the kernel's public API without saying so. Style and naming are Nit at most.

## Always check

- Tool results and errors are returned to the model, never thrown out of the loop.
- File edits keep encoding, BOM, line endings and the trailing newline; replacement text is written literally.
- Paths and shell commands work on Windows (Git Bash and PowerShell) as well as POSIX.
- New behaviour has a unit test that runs without network or API keys, for what the code alone decides.
- A change to what the model sees or does says which real run showed it working (AGENTS.md, Tests). Without one, that is
  Important, unless the maintainer let it pass there because the provider is down.
- No API key, token or personal data in code, tests, fixtures or logs.

## Keep it quiet

- Report at most five Nits.
- Skip lockfiles, `docs/` and generated files.
- Every behaviour claim names a file and line.
- Tag findings that were already broken before this PR as Pre-existing.

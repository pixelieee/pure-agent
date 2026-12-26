# Contributing

Pure Agent is written mostly by an agent and merged through one loop. Each rule below cites the practice it copies;
numbers we chose without a source are marked as ours to revisit.

## The loop

1. **Pick** one item: an open issue, or the next step of the layout in [ARCHITECTURE.md](ARCHITECTURE.md). One
   pull request = one change.
2. **Branch** from `main`: `feat/…`, `fix/…`, `chore/…`, `docs/…`.
3. **Check locally before pushing**: `npm test` (build + unit tests, seconds, no network). Model-facing changes are
   also run end to end with `pure "<task>"` on a real model. Cheap checks run before shared CI and review time is
   spent ([Claude Code team][verify]). The commands, the code style and the docs rules are in
   [AGENTS.md](AGENTS.md).
4. **Open the pull request** with a title in the format below and the template filled in, including how it was
   verified.
5. **CI**: the single required check `ci-ok` passes.
6. **Review**: one independent review pass, findings fixed or answered on the same branch.
7. **Merge**: squash, by the agent, once `ci-ok` is green and every finding is fixed or answered.
8. **Release**: from `main`, after live-model tests pass (below).

## Titles

PR titles follow [Conventional Commits][cc]: `type(scope): summary`. The squash commit on `main` takes the PR
title, so this is also the shape of the history. Most agent repos do this. Of their last 20 merged PRs (Dec 2026):
opencode, kimi-code and hermes 20, pi 19, gemini-cli 18, goose 16; cline 8 and codex 0 use plain sentences.

- **type**: `feat`, `fix`, `perf`, `refactor`, `test`, `docs`, `ci`, `build`, `chore`, `revert`; it matches
  the branch prefix. `!` after the scope marks a breaking change.
- **scope**: the package or area, lower case: `ai`, `core`, `harness`, `tui`, `code`, `team`, `bench`; several are comma-separated.
  Leave it out for repo-wide changes (`ci: …`).
- **summary**: imperative ("stop …", not "Stops …"), starting in lower case; names and acronyms keep their case
  (`UTF-8`, `YAML`, `CI`). No full stop; the whole title is at most 72 characters.

`scripts/check-pr-title.mjs` checks the shape in CI, and again when the title is edited; whether the summary is
imperative and in the right case is for review, since a summary may start with a name. Titles from GitHub's revert
button (`Revert "…"`) pass at any length if the quoted title is valid.

Issues are different: the title is one plain sentence that states the problem or the need ("Symlinks can read or
write outside the working directory"), and labels carry the rest, as in opencode and hermes:

- `type/bug`, `type/feature` or `type/chore`; the issue forms in `.github/ISSUE_TEMPLATE` set the type;
- `area/core`, `area/cli`, `area/team`, `area/ci`;
- `security` when it crosses a permission, sandbox or credential boundary; `P1`–`P3` for priority.

## Size

Measured on the last 100 merged PRs (Dec 2026): median 60–345 changed lines, p90 460–2,600, across pi, opencode,
gemini-cli, kimi-code, MiniMax Code, Hermes, Goose, Cline, vitest and changesets; pi's own agent bot keeps a median
of 21. Google calls ~100 lines reasonable and 1,000 usually too large ([Small CLs][google]); SmartBear recommends
reviewing 200–400 lines at a time ([SmartBear][smartbear]). For agent-authored PRs, size predicts merging only
weakly (Cliff's δ 0.17, n = 33,596), and failed CI predicts it more strongly (δ 0.24) ([Ehsani et al.][aidev]).

So, counting lines outside tests, docs, lockfiles and assets (`scripts/check-pr-size.mjs`):

| Size | Lines | CI |
|---|---|---|
| XS / S / M | < 250 | the target for agent PRs |
| L | 250–999 | warning from 400 |
| XL | ≥ 1000 | fails unless labelled `large-ok` (imports and generated code only) |

Split larger work by layer: kernel change, then the package that uses it, then docs. Size does not decide who
reviews; risk does (next section), as at Anthropic, whose size-based router flagged too many safe changes
([PRs doubled][prs]).

## Review

- **One reviewer, tuned, not stacked.** Every PR gets one review pass by a fresh agent that did not write the code,
  at correctness first. Its rules live in [REVIEW.md](REVIEW.md) and are read from `main`, never from the PR under
  review ([Claude Code team][verify]).
- **Every finding is fixed or answered** with a one-line reason on the PR ([Goose][goose]). Findings are tagged
  Important, Nit or Pre-existing; pre-existing bugs are not the PR's to fix.
- **Three rounds, then a person.** If a check or finding still fails after three fix attempts, stop and hand the
  PR to a human ([Claude Code team][verify]).
- **High-risk paths get a stricter pass.** The maintainer delegated merging to the agent, so instead of a human
  approval these PRs get a second, separate review at high effort plus a security review, and the PR description
  says which high-risk path it touches and why:
  - `.github/**`, `REVIEW.md`, `CONTRIBUTING.md`, `scripts/check-pr-size.mjs`, `scripts/check-pins.mjs`, `scripts/check-pr-title.mjs` (the rules that judge changes);
  - the kernel's public API and event format: `packages/core/src/index.ts`, `types.ts`, `log.ts`, and
    `packages/harness/src/index.ts`;
  - permissions, credentials or sandbox code, and anything that publishes a release;
  - anything that weakens CI ([GitHub][gh-agents]).
  A change that weakens CI or a security finding that can't be fixed goes to the maintainer instead of being merged.

## CI

One required aggregate check, `ci-ok`, that fails if any job failed or was cancelled, so jobs may be skipped safely
(codex, changesets, cline, hermes do this). Jobs: build and unit tests on Ubuntu (Node 20, 22) and Windows (Node 22);
`actionlint` plus a check that every action is pinned to a commit SHA (gemini-cli, changesets); the size and title
checks.
Runs on a pull request are cancelled when a newer commit is pushed; runs on `main` always finish. Median PR CI time
in comparable repos is 4–10 minutes (pi 4.2, hermes 5.4, kimi-code 6.8, MiniMax 10.1); ours should stay under 5.

## Tests

| Kind | When | Needs |
|---|---|---|
| Unit, scripted model (`npm test`) | every push; required | nothing |
| Live model (`npm run test:live`) | on your machine, before a model-facing change merges and before every release | the provider and key your `pure` uses |

- Unit tests never call a model or the network (pi uses a faux provider the same way). They show that the code is
  right, not that a model can use it; [AGENTS.md](AGENTS.md#tests) says which kind a change needs.
- Live scenarios (`test/live/run.mjs`) cap turns and time (not tokens), and are judged by the files a run leaves, not by the
  model's words. The pull request says which model ran and what came out ([Anthropic postmortem][postmortem]). When
  the provider is down, the maintainer (a person, not the agent that merges) may let it merge without and says so there.
- CI does not run them: there is no key in CI. If that changes, never for fork PRs ([Goose][goose]).
- **Flaky tests are not retried.** No sleeps, no retry loops; find the cause or delete the test and write down why
  ([Claude Code team][verify]).

## Merge

Squash merge, linear history, no force pushes to `main` (opencode, codex, cline, kimi-code, vitest, changesets).
Commit messages end with how the change was verified, e.g. `Verified: npm test; live openai` or `Verified: none
(docs only)`, so unverified commits can be found later ([Claude Code team][verify]).

## Release (from the first npm publish)

Changesets for versions; the publish job alone runs in a protected `npm` environment that a person approves, with
npm trusted publishing (OIDC, no stored token) and automatic provenance ([npm][npm-tp]; changesets, vitest,
kimi-code). Publish to the `next` dist-tag first, then promote to `latest`. Publishing is never retried
automatically (vercel/ai).

## Outer loop

Monthly: count reverts per 1,000 merged PRs and PRs a person rejected, and turn findings that repeat in two or more
PRs into REVIEW.md rules; delete rules that stopped catching anything ([PRs doubled][prs], [Claude Code team][verify]).

## Secrets

API keys live only in GitHub Actions secrets or your own environment, never in the repository, a pull request, an
issue or a chat. `gh secret set OPENAI_API_KEY` prompts for the value without echoing it. Vulnerabilities are
reported privately, as [SECURITY.md](SECURITY.md) describes, never in a public issue.

[verify]: https://claude.dev/blog/how-the-claude-code-team-thinks-about-verification/
[prs]: https://claude.dev/blog/our-prs-doubled-every-45-days/
[google]: https://google.github.io/eng-practices/review/developer/small-cls.html
[smartbear]: https://smartbear.com/learn/code-review/best-practices-for-peer-code-review/
[aidev]: https://arxiv.org/abs/2601.15195
[goose]: https://github.com/aaif-goose/goose/blob/main/CONTRIBUTING.md
[gh-agents]: https://blog.github.com/ai-and-ml/github-copilot/agent-pull-requests-are-everywhere-heres-how-to-review-them/
[postmortem]: https://www.anthropic.com/engineering/april-23-postmortem
[npm-tp]: https://docs.npmjs.com/trusted-publishers
[cc]: https://www.conventionalcommits.org/en/v1.0.0/

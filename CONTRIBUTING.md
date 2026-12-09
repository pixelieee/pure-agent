# Contributing

Pure Agent is built mostly by an agent, reviewed and released through one loop. The loop is written for speed
where mistakes are cheap and for care where they are not.

## The loop

1. **Pick** the next item from the roadmap in [DESIGN.md](DESIGN.md). One pull request = one change.
2. **Branch** from `main`: `feat/…`, `fix/…`, `chore/…`, `docs/…`.
3. **Build and test locally**: `npm test` (build + unit tests, a few seconds, no network, no API key).
4. **Open the pull request** with the template filled in. Keep it reviewable:
   - at most **500 changed lines** outside tests, docs, lockfiles and assets (CI checks this);
   - split by layer when larger: kernel change, then the package that uses it, then docs;
   - `large-ok` label only for imports or generated code that cannot be split.
5. **CI** (required to merge): build and unit tests on Ubuntu (Node 20, 22) and Windows (Node 22), plus the size
   check. Target under 5 minutes.
6. **Review**: an automated review pass on every pull request (correctness first, then simplification); findings
   are fixed on the same branch. A human review is required for changes to the kernel's public API, the event
   schema, permissions, credentials handling, or the release workflow.
7. **Merge**: squash merge when CI is green and review findings are resolved. Delete the branch.
8. **Release**: from `main`, by tag, after the live-model tests pass (below).

## Tests

| Kind | Where | When | Needs |
|---|---|---|---|
| Unit | `test/*.test.mjs`, fake model client | every push, required | nothing |
| Live model | `npm run test:live` (to be added with the model adapters) | label `live` on a PR, nightly, and before every release | `OPENAI_API_KEY` as a repository secret; spend capped per run |

Unit tests never call a real model or the network. Live tests are never required for an ordinary merge, so a
provider outage does not block work; they are required for a release.

## Secrets

API keys live only in GitHub Actions secrets or your own environment. Never in the repository, a pull request, an
issue, or a chat. Set the test key with `gh secret set OPENAI_API_KEY` (it prompts without echoing).

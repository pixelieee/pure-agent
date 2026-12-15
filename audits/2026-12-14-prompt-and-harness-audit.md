# Prompt audit and harness audit of pure-agent

Method: the `claude-api` skill's `prompt-audit` (shared/prompt-audit.md) and `harness-audit` (shared/harness-audit.md), run together on 2026-12-14.

## Assumptions and scope

- **Project root:** a `git worktree` checkout of origin/main 2521e0f. Its `.git` is a file, so **git history was skipped**. Re-running the audit on the main checkout would add provenance.
- **Target model:** Claude Opus 5.5 (`claude-opus-5-5`). It is the newest model the repository's code points at, and the default when no provider is given (`packages/core/README.md`).
  - pure also runs on OpenAI and OpenAI-compatible hosts. Following the harness-audit rule, only the Claude route was audited as a harness. The prompt text is shared by every provider, so each prompt finding below also says what it would mean on the other routes (gpt-5.x, deepseek).
- **Prompt surface audited:**
  - `defaultSystemPrompt` (packages/core/src/agent.ts:195)
  - the compaction prompt and `FALLBACK_SYSTEM` (packages/core/src/compaction.ts:219-263)
  - the built-in sub-agent briefs and the `agent` tool (packages/code/src/session/agents.ts)
  - the `/review` prompt (packages/code/src/session/review.ts)
  - tool descriptions: core tools in packages/core/src/tools/*.ts; `tool_search` and `tool_call` in deferred.ts; `skill` in skills.ts; `ask_user` in packages/code/src/session/ask-user.ts
  - `AGENTS.md`
- **Harness surface audited:**
  - the loop (agent.ts:870-1000)
  - the Anthropic request builder (packages/ai/src/providers/anthropic.ts)
  - compaction and the post-compaction history view (compaction.ts, log.ts `fold`)
  - the repeat guard (packages/code/src/session/repeat-guard.ts)
  - sub-agent spawning (agent.ts:690-765)
  - tool result formatting (tools/util.ts `truncate`, tools/search.ts)
- **No logs or transcripts were read.** The repository keeps none, and session JSONL files live outside it.
- **Files not audited:** env, credential and key files, coding agents' settings files and MCP server entries were not audited, and any search match in them was discarded, so check any setting or model ID kept only there.

## Summary

**Highest-impact findings:**
1. **Compaction can break every Claude session that runs long enough to compact (harness, high).**
   - pure compacts by keeping a recent tail verbatim and putting a summary in front of it.
   - The kept assistant turns still carry their thinking blocks, but the history before them has changed. On Claude Opus 5.5, that history check (prefix binding) is enforced by default for accounts created on or after 2026-08-31.
   - So the first request after a compaction can return a 400.
2. **The tool descriptions are under-described (prompt Group 3, medium).**
   - Most are one or two sentences and leave out limits the code enforces: grep stops at 200 matches and silently skips binary files and files over 1 MB; glob stops at 500 results; shell output is cut to 20,000 + 10,000 characters; read output is cut to 30,000 characters.
   - Group 3's rule is that tool descriptions should state the contract and its limits, and that under-description is the common failure here.
3. **The system prompt carries a generic booster and a verification ritual (prompt Group 1a / 1d, medium).**
   - The line is "Work until the task is done, and verify your work when you can".
   - The Opus 5.5 section starts from Opus 5's tuning, which says to remove both kinds of line and re-test.

**Counts:**

| Audit | Group | Findings |
|---|---|---|
| Prompt | Group 1 (dated text) | 1 |
| Prompt | Group 2 (configuration files) | 0 (AGENTS.md is clean) |
| Prompt | Group 3 (tool descriptions) | 1 |
| Prompt | Group 4 (request config) | covered by the harness audit |
| Harness | H1 (guards the model no longer needs) | 0 |
| Harness | H2 (per-model settings) | 1 |
| Harness | H3 (mechanics that break on newer models) | 3 |
| Harness | H4 (problems that do not depend on the model) | 4 (F10 added 2026-12-15) |
| Harness | Worth adding | 1 |

**What is already right**, so that "fix everything" doesn't reach it:
- adaptive thinking with explicit effort
- `max_tokens` 64,000, which matches the section's starting point
- no forced `tool_choice` and no sampling parameters
- `refusal` handled, with server-side fallbacks on by default
- `eager_input_streaming`
- a frozen tool list, with mid-session context sent as appended `<notice>` blocks
- a stable request-field order
- visible truncation markers
- errors that say what to do next
- the turn limit is shown to the model, with a last no-tools turn

This audit did not run your code or prompts, so it has not measured what any change does on your project. Test each change before you rely on it.

**Status (2026-12-15):**

| Finding | State |
|---|---|
| F1 thinking blocks after compaction | fixed (#172) |
| F2 tool contracts, F6 silent skips | fixed (#173) |
| F3 booster and verification line | removed (#174) |
| F10 output cap vs. compaction reserve | fixed (see F10) |
| F4, F5, F7, F8, F9 | open |

---

## Findings, highest confidence first

### F1. Kept turns replay thinking blocks after a compaction
- **Location:** packages/core/src/log.ts:84-88 (`fold`); requests are built in packages/ai/src/providers/anthropic.ts:68-99
- **Evidence:** `fold` emits the summary head, then `apply(messages, structuredClone(log[i]))` for each kept event from `rec.firstKept`. `model_response` content goes through whole, `thinking` blocks and signatures included. `anthropic.ts` sends no `block_binding` setting.
- **Pattern:** H3, history edits between requests (keep-tail compaction). Tag: none.
- **Assumption:** thinking blocks are valid whatever came before them.
- **Tuned for:** unknown (history skipped). The mechanism predates preserved thinking.
- **Why it no longer holds:**
  - On Opus 5.5, a thinking block is bound to the exact system prompt, tools and earlier messages it was produced with. This is enforced by default for accounts created on or after 2026-08-31.
  - Per the section, any assistant turn re-inserted after a compaction must have its `thinking` / `redacted_thinking` blocks removed, or `drop_block` must be set.
- **Confidence:** High (the target section names it; the request errors on the target).
- **Action:** rewrite.
  - Strip thinking blocks from kept assistant turns in `fold`. This is provider-neutral: OpenAI and Chat Completions turns carry no Anthropic thinking.
  - Separately, measure whether also sending `prefix_mismatch_behavior: "drop_block"` (beta `thinking-binding-controls-2026-08-01`) is worth it as a safety net. It is not needed once the fold is fixed.

### F2. Tool descriptions leave out the contract the code enforces
- **Location:**
  - packages/core/src/tools/files.ts:26-28 (read), 61 (write), 90-91 (edit), 123 (ls)
  - search.ts:18-19 (glob), 37 (grep)
  - shell.ts:6-7
- **Evidence:** e.g. grep is "Search file contents with a JavaScript regex. Returns 'path:line: text'. Optionally limit to a subdirectory or file glob."
  - The code stops at 200 matches, clips lines at 300 characters, skips binary files and files over 1 MB, and skips `.git`, `node_modules`, `dist` and the rest of `IGNORED_DIRS`.
- **Pattern:** prompt Group 3, under-described.
- **Why obsolete:** a description that differs from the behaviour sends the model down paths no prompt can fix. For example, "No matches." from a grep that skipped a 2 MB generated file reads as proof of absence.
- **Confidence:** Medium.
- **Action:** add the missing contract text (diff D2). Contract only: no steering, no examples.

### F3. A booster and a generic verification line in the system prompt
- **Location:** packages/core/src/agent.ts:200
- **Evidence:** "Work until the task is done, and verify your work when you can. Be concise."
- **Pattern:** 1a (generic booster "work until done") and 1d (verification ritual that names no check). Tag: Verification rituals.
- **Why obsolete:**
  - The Opus 5.5 section starts from Opus 5's tuning: Opus 5 checks its own work unprompted, so generic verify lines only add turns.
  - "Work until done" is the "do not stop early" booster, which on this target is deleted rather than rewritten.
- **First-principles note:** the line costs a few tokens on every request. Its only justification would be a failure it prevents.
  - Nothing in the repository records such a failure on Claude.
  - On deepseek or gpt-5.x it may still help. Measure it per provider; don't assume either way.
- **Confidence:** Medium.
- **Action:** remove. Keep "Be concise." (diff D3).

### F4. With `--no-thinking-display`, Opus 5.5's between-tool notes disappear
- **Location:** packages/ai/src/providers/anthropic.ts:70, 92
- **Evidence:** `display = req.showThinking ? "summarized" : "omitted"`.
- **Pattern:** H2, progress updates; Opus 5.5 section, "Text between tool calls comes back in thinking blocks".
- **Why it no longer holds:**
  - On Opus 5.5, notes longer than a sentence or two between tool calls come back as `thinking` blocks.
  - Under `omitted` they are empty, so a user who turned thinking display off sees a silent TUI for the whole turn.
  - The default (`showThinking` true, so `summarized`) is not affected.
- **Confidence:** High for the mechanism; the impact is limited to that setting.
- **Action:** rewrite: use `display: "updates"` (beta `thinking-display-updates-2026-08-18`) instead of `omitted` (diff D4).

### F5. `/effort` changes top-level effort mid-conversation
- **Location:** packages/ai/src/providers/anthropic.ts:94; the `/effort` command
- **Pattern:** H3, effort changed at the top level mid-conversation.
- **Why it matters:** a top-level change re-bills the whole cached prefix. Opus 5.5's cache reads are 0.05x input, so a miss costs relatively more.
- **Confidence:** Medium.
- **Action:** measure.
  - The change to test is per-message effort (beta `mid-conversation-output-config-2026-07-01`).
  - Metric: cache-read share and cost per completed task around `/effort` switches.

### F6. Grep and glob silently drop part of the search space
- **Location:** packages/core/src/tools/search.ts:71 (skips binary files and files over 1 MB with no count) and 28/77 (the stop markers are present, which is fine)
- **Pattern:** H4, a failure that looks like success.
- **Confidence:** Medium.
- **Action:** rewrite.
  - Count the skipped files and add "(N files skipped: binary or over 1 MB)" to the result.
  - This pairs with F2's description text. Report and measure them as one change.

### F7. Measured values with no recorded measurement on the target

| Value | Where | Tuned for |
|---|---|---|
| `maxTurns` 100 | agent.ts:873 | unknown |
| repeat guard 3/5/8/12, stop at 13 | repeat-guard.ts:20 | kimi-cli / Kimi Code / DeepSeek Harness numbers |
| sub-agent concurrency 4, depth 1 | agents.ts:161 | unknown |
| shell timeout 120 s | shell.ts:17 | unknown |
| compaction threshold: window minus max(16,384, 15%) | compaction.ts:83 | unknown |

- **Pattern:** H3 (caps) and H4 (compaction trigger).
- The compaction trigger is far above the API default for a 1M window, so it is not the re-set case.
- **Confidence:** Medium.
- **Action:** measure. On a fixed task set, per provider: the distribution of turns per task, how often the repeat guard fires and whether the repeat was legitimate, spawns per task, shell calls that time out, and compactions per task. Record a capped run as "capped".

### F8. An empty `end_turn` reply ends the run with the previous text as the result
- **Location:** packages/core/src/agent.ts:955-993
- **Evidence:** `if (text) result = text;`. Then, with no calls and no text, the Stop hooks fire and the run ends with `end_turn`.
- **Pattern:** H4, empty reply accepted.
- **Confidence:** Low. No logs show it happening.
- **Action:** flag. Consider recording "empty reply" as its own stop reason rather than returning a stale result.

### F9. No way for an unattended run to report a broken task or environment
- **Location:** where the bench harness defines its tools (packages/bench/src)
- **Pattern:** Worth adding. `pure` runs unattended under `@pure-agent/bench` (SWE-bench, Harbor).
- **Tuned for:** none (a missing piece).
- **Confidence:** Medium.
- **Action:** add a `report_issue` tool, only in bench runs.
  - Its description asks the agent to name what is broken and to include no secrets or file contents.
  - It returns the same fixed acknowledgment every time.
  - Reports go into the bench report.

### F10. The output cap spends the compaction reserve on estimate error
Added 2026-12-15, while reviewing PR #177 (wait for the end of a tool round before compacting).
- **Location:** packages/core/src/compaction.ts:87 (`outputCap`); packages/core/src/agent.ts `request()`.
- **Evidence:**
  - Automatic compaction starts at the window less the reserve, max(16,384, 15% of the window): 170,000 on a 200,000 window. It compares the *measured* size: the input tokens the last response reported, plus an estimate of what came after.
  - `outputCap` instead takes a *pure estimate* of the whole request and subtracts a margin of max(4,096, 15% of it) for estimate error.
  - At 170,000 tokens that margin is 25,500 of the 30,000 reserved, so the reply gets about 4,500 tokens. Below 64,000 (the default `max_tokens`) from about 118,000 tokens on.
- **Pattern:** H4. Two parts of the harness measure the same conversation two ways. The reserve documented as "tokens left free for the reply" is mostly spent on uncertainty that is no longer there once the provider has reported the size.
- **Consequence:** near the threshold, a thinking model's reply can be cut off. Any rule that delays compaction (#177) has no room to work with: it could only wait while the reply had 1,024–4,500 tokens, over a band of about 3,000 tokens.
- **Confidence:** High (arithmetic on the defaults).
- **Action:** rewrite (fixed in the PR that closed #177).
  - `outputCap` counts the request the way `contextUsage()` does: the reported size plus an estimate of the rest, with the error margin taken on the estimated part only.
  - At the threshold the reply then has about the reserve less 4,096 (about 25,900 on 200,000), and the full 64,000 until about 132,000.
  - #177 was closed rather than rebased. In an agentic run almost every request is mid-round (the model keeps calling tools until it is done), so "wait for the round to end" mostly delays compaction to the same mid-round point, at a larger size.
- **Still open:** whether a compaction policy that prefers turn boundaries is worth it. Measure on long real sessions with `@pure-agent/bench` (compactions per task, truncated replies, task score) before changing the threshold itself.

### Not findings (keep list)
- the permission gates
- protected paths, which always ask
- secret scrubbing
- the `/review` reviewer: it runs once on demand and is not a per-step reviewer
- the explore/general sub-agents: optional tools, not a mandate
- `ask_user`'s description: a contract with reasons
- the skill tool's trigger line
- the turn-limit notice
- the summary prompt's rules: they are context the model can't infer, such as what is re-sent after compaction

---

## Proposed diff (not applied)

Each hunk below is labelled with its type:
- **Behavioral** hunks (D1, D3, D4) should be measured one at a time.
- **Mechanical** hunks (D2, D6) state existing behaviour.

**D1 (F1, behavioral): strip thinking from kept turns after a compaction.**

```diff
--- a/packages/core/src/log.ts
+++ b/packages/core/src/log.ts
@@ export function fold(log: readonly LogEvent[]): Message[] {
   const first = log[rec.firstKept];
   messages.push({ role: "user", content: structuredClone(epochHead(rec, first)) });
-  for (let i = rec.firstKept + (first?.type === "user" ? 1 : 0); i < c; i++)
-    if (log[i]!.type !== "instructions") apply(messages, structuredClone(log[i]!));
+  // Kept turns now follow a different history, so their thinking blocks would fail the API's prefix check
+  // (Claude Opus 5.5, Fable 5.x): replay them without it. Turns after the compaction keep theirs.
+  for (let i = rec.firstKept + (first?.type === "user" ? 1 : 0); i < c; i++) {
+    const ev = structuredClone(log[i]!);
+    if (ev.type === "instructions") continue;
+    if (ev.type === "model_response")
+      ev.message.content = ev.message.content.filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking");
+    apply(messages, ev);
+  }
   for (let i = c + 1; i < log.length; i++) apply(messages, structuredClone(log[i]!));
```

Add a test in `packages/core/test` asserting that `fold` after a compaction yields no thinking blocks before the compaction point, and keeps them after it.

**D2 (F2, mechanical: states existing behaviour).**

```diff
--- a/packages/core/src/tools/search.ts
+++ b/packages/core/src/tools/search.ts
-  description: "Search file contents with a JavaScript regex. Returns 'path:line: text'. Optionally limit to a subdirectory or file glob.",
+  description:
+    "Search file contents with a JavaScript regex. Returns 'path:line: text', one line per match, lines clipped at 300 characters. " +
+    "Optionally limit to a subdirectory or a file glob. Skips .git, node_modules, dist and similar directories, binary files and " +
+    "files over 1 MB, and stops after 200 matches. Use read to see a match in context.",
-    "Find files by glob, e.g. 'src/**/*.ts' or '*.json' (no '/' = match file names at any depth). " + "Skips .git, node_modules, dist and similar.",
+    "Find files by glob, e.g. 'src/**/*.ts' or '*.json' (no '/' = match file names at any depth). " +
+    "Skips .git, node_modules, dist and similar. Returns paths relative to the working directory and stops after 500.",
--- a/packages/core/src/tools/shell.ts
+++ b/packages/core/src/tools/shell.ts
-    "Run a shell command in the working directory. Returns exit code, stdout and stderr. " + "Commands must not wait for interactive input.",
+    "Run a shell command in the working directory, in the shell named in the system prompt. Returns the exit code, stdout and stderr; " +
+    "stdout over 20,000 and stderr over 10,000 characters keep their start and end, with the middle omitted. " +
+    "Stdin is closed, so a command that waits for input hangs until the timeout (default 120 s, at most 3600), then is killed.",
--- a/packages/core/src/tools/files.ts
+++ b/packages/core/src/tools/files.ts
-    "Read a text file. Lines are prefixed with their 1-based number and a tab. " +
-    "Use offset/limit to page through large files (default: first 2000 lines).",
+    "Read a text file. Lines are prefixed with their 1-based number and a tab; the prefix is not part of the file. " +
+    "Use offset/limit to page through large files (default: first 2000 lines). Output over 30,000 characters keeps its " +
+    "start and end with the middle omitted: page with offset/limit instead. A directory is an error: use ls.",
```

Check the stdin claim against `LocalExecutor.exec` before landing it. The audit read no executor code, so if stdin is not closed there, drop that sentence.

**D3 (F3, behavioral).**

```diff
--- a/packages/core/src/agent.ts
+++ b/packages/core/src/agent.ts
-    "Work until the task is done, and verify your work when you can. Be concise.",
+    "Be concise.",
```

Measure per provider: Claude Opus 5.5, gpt-5.x and deepseek-v4. Keep the line on any provider where removing it lowers the completion rate.

**D4 (F4, behavioral).**

```diff
--- a/packages/ai/src/providers/anthropic.ts
+++ b/packages/ai/src/providers/anthropic.ts
-    const display = req.showThinking ? "summarized" : "omitted";
+    // "updates": Opus 5.5 / Fable 5.x return the notes between tool calls in thinking blocks; this keeps them
+    // readable while the reasoning itself stays hidden.
+    const display = req.showThinking ? "summarized" : "updates";
```

The beta `thinking-display-updates-2026-08-18` must also go into `betas`, merged with the fallback beta.

**D6 (F6, mechanical).** Count the files grep skips and append `(N files skipped: binary or over 1 MB)` when N > 0.

## Verification plan (Step 7)
- **Task set:** 20–30 fixed tasks from real sessions, plus the hardest tasks pure fails today.
  - Run each provider at its usual effort.
  - Run the unchanged version 3 times to see the spread.
- **One finding at a time**, measuring score, cost per completed task, turns, and capped or truncated runs.
- **For D1:** first add a task long enough to compact, on Opus 5.5 with an account under prefix enforcement. It should fail before the fix and pass after.
- **For D3:** first add the failure the line was written for (an early stop with work left undone). Keep the line on any provider where removing it raises early stops.
- `@pure-agent/bench` is the place for all of this. There is no eval for the Claude route yet; build one before taking D3.

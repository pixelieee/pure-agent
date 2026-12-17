# The demo session

[pure-agent.dev/demo](https://pure-agent.dev/demo/) plays one recorded session of `pure`. This folder holds the
recording, the session log, and the scripts that made and play them.

| File | What it is |
| --- | --- |
| `fix-a-failing-test.cast` | The terminal recording, [asciicast v2](https://docs.asciinema.org/manual/asciicast/v2/): every byte pure printed, with the time it arrived, and the keys the recorder pressed (`"i"` events). Plays in any asciicast player, e.g. `asciinema play`. |
| `fix-a-failing-test.jsonl` | pure's own session log of the same run: each model response, approval and tool result. |
| `fix-a-failing-test.json` | The frames the page plays, made from the cast by `build.mjs`. |
| `record.mjs` | Runs `pure` in a pseudo-terminal and writes the cast. |
| `build.mjs` | Replays the cast through a headless xterm and writes the frames. |
| `player.js`, `demo.js`, `demo.css` | The page's player. |

## The run

The project was three files in a new git repository: `package.json` (`"test": "node --test"`), `format.js` and
`format.test.js`. `format.js` rounded the seconds after splitting off the minutes, so 119.6 s came out as
`1m 60s`; one of the four tests expected `2m`:

```js
export function formatDuration(ms) {
  const total = ms / 1000;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = Math.round(total % 60);
  const parts = [];
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  if (s || !parts.length) parts.push(`${s}s`);
  return parts.join(" ");
}
```

```js
test("zero", () => assert.equal(formatDuration(0), "0s"));
test("seconds", () => assert.equal(formatDuration(45_000), "45s"));
test("hours, minutes and seconds", () => assert.equal(formatDuration(3_725_000), "1h 2m 5s"));
test("rounds up into the next minute", () => assert.equal(formatDuration(119_600), "2m"));
```

`record.mjs` started Pure Code v0.1.0 (built from `main` at 255d324) on Windows 11 in a 96×28 pseudo-terminal,
with `-m custom/deepseek-v4-pro --effort high` and a fresh `PURE_HOME`. `custom` was an OpenAI-compatible
endpoint, reached through a local pass-through and declared in that home's `config.json`. The recorder typed
`npm test is failing. Find the cause and fix it.` and pressed `y` at each of the four approvals. pure's own timer
put the turn at 41 s.

The fix is pure's, as it made it: it carries 60 seconds into the minutes (and 60 minutes into the hours) rather
than rounding before it splits.

This is the first run that finished. Three earlier attempts on 17 December 2026 were stopped or failed for
reasons outside pure: the recorder waited for a silence the animated start screen never gave, every request
to the first model tried (an OpenAI one) failed before pure ran a tool, and the recorder answered only the first of two
approval prompts shown back to back.

## What was changed

- The page shortens pauses longer than 2 s to 2 s, as asciinema's `idle_time_limit` does. The cast keeps the
  real timing.
- The session log has each model response's `id` removed. Nothing else in it was edited.

## Adding eval results

The page makes no performance or comparison claims. When the eval runs are published, their result goes in a
`<section>` between the player and "Try it on your own code" in both `index.html` files, where a comment marks
the place: tokens per solved task and pass rate, same model for every agent, each figure linking to the published
trajectories. The section takes the home page's `.code` and `.features` styles and needs no new CSS.

## Making a new one

```sh
npm install --no-save node-pty@1
DEMO_MODEL=openai/gpt-6.3-astra node docs/demo/record.mjs packages/code/dist/main.js <project> docs/demo/<name>.cast -- "<task>"
node docs/demo/build.mjs docs/demo/<name>.cast docs/demo/<name>.json
```

The session log is in the `sessions` folder `record.mjs` prints when it ends.

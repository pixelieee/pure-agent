// /narrate: turns the reminders to say what the model does on and off, at once and for later sessions.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { narrate } from "../dist/commands/narrate.js";
import { readConfigs } from "../dist/config/settings.js";

test("/narrate on and off change it now and are saved; without a word it says which it is", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pure-narrate-"));
  const was = process.env.PURE_HOME;
  process.env.PURE_HOME = home;
  t.after(() => {
    if (was === undefined) delete process.env.PURE_HOME;
    else process.env.PURE_HOME = was;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const now = { on: false, reaches: true };
  const said = [];
  let rejected = 0;
  const out = { print: (...lines) => said.push(...lines), note: (text) => said.push(text), rejected: () => rejected++ };
  const type = (arg) => {
    said.length = 0;
    narrate.run({ out, narrate: now }, arg);
    return said.join("\n");
  };
  const saved = () => readConfigs(home, home, assert.fail).user.narrate;

  assert.match(type(""), /^off: /);
  assert.equal(saved(), undefined, "asking saves nothing");
  assert.match(type(" on "), /^on: /);
  assert.deepEqual([now.on, saved()], [true, true]);
  assert.match(type("off"), /^off: /);
  assert.deepEqual([now.on, saved()], [false, false]);
  assert.match(type("maybe"), /\/narrate on · \/narrate off/);
  assert.deepEqual([now.on, rejected], [false, 1]);

  now.reaches = false;
  assert.match(type("on"), /^on, but not in this session/);
  assert.equal(saved(), true);
  fs.rmSync(path.join(home, "config.json"));
  fs.mkdirSync(path.join(home, "config.json")); // it can't be written
  now.reaches = true;
  assert.match(type("off"), /^.*not saved, so for this session only: .*\noff: /s);
  assert.equal(now.on, false);
});

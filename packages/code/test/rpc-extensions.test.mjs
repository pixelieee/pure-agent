// What the agent is given besides its tools, over --rpc (modes/rpc-extensions.ts): instruction files and skills.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { api, client, tmp } from "./cli-harness.mjs";

const write = (file, text) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text), file);
/** A home, pure's own and the user's, and a repository to work in. */
const place = () => {
  const [home, cwd] = [tmp(), tmp()];
  fs.mkdirSync(path.join(cwd, ".git"));
  const user = tmp();
  return { home, cwd, env: { PURE_HOME: home, HOME: user, USERPROFILE: user } };
};

describe("--rpc instructions", () => {
  test("the files as the next task has them, before the first and after an edit, and the skipped ones", async () => {
    const { home, cwd, env } = place();
    const mine = write(path.join(home, "AGENTS.md"), "mine\n");
    const theirs = write(path.join(cwd, "AGENTS.md"), "x".repeat(40_000));
    const shadowed = write(path.join(cwd, "CLAUDE.md"), "other");
    const c = await client(["-C", cwd], env);
    const over = { path: mine, reason: "budget", bytes: 5 };
    assert.deepEqual(await c.ask({ type: "instructions" }), {
      type: "instructions",
      off: false,
      files: [{ path: theirs, source: "project", bytes: 40_000, truncated: true }],
      skipped: [{ path: shadowed, reason: "shadowed" }, over],
      req: 1,
    });
    fs.writeFileSync(theirs, "short");
    const { files, skipped } = await c.ask({ type: "instructions" });
    assert.deepEqual(files, [
      { path: mine, source: "user", bytes: 5 },
      { path: theirs, source: "project", bytes: 5 },
    ]);
    assert.deepEqual(skipped, [{ path: shadowed, reason: "shadowed" }]);
    await c.close();
  });

  test("off with --no-context-files", async () => {
    const { home, cwd, env } = place();
    write(path.join(home, "AGENTS.md"), "mine");
    const c = await client(["-C", cwd, "--no-context-files"], env);
    const { off, files, skipped } = await c.ask({ type: "instructions" });
    assert.deepEqual([off, files, skipped], [true, [], []]);
    await c.close();
  });
});

describe("--rpc skills", () => {
  const skill = (root, name, text) => path.dirname(write(path.join(root, "skills", name, "SKILL.md"), `---\nname: ${name}\n${text}\n---\nDo it.\n`));

  test("where each is from, who may use it, and what was skipped; reload finds new ones and tells the model", async () => {
    const { home, cwd, env } = place();
    const extra = tmp();
    write(path.join(home, "config.json"), JSON.stringify({ skills: { paths: [extra] } }));
    const agents = path.join(cwd, ".agents");
    const deploy = skill(agents, "deploy", "description: Ship it\ndisable-model-invocation: true");
    const mine = skill(home, "mine", "description: Mine\nuser-invocable: false");
    const other = skill(extra, "other", "description: Other");
    skill(home, "broken", "license: none");
    const c = await client(["-C", cwd], env);
    const one = await c.ask({ type: "skills" });
    const row = (name, description, source, dir, modelInvocable, userInvocable) => ({
      name,
      description,
      source,
      path: dir,
      modelInvocable,
      userInvocable,
    });
    assert.deepEqual(one.skills, [
      row("deploy", "Ship it", "project", deploy, false, true),
      row("mine", "Mine", "user", mine, true, false),
      row("other", "Other", "path", other, true, true),
    ]);
    assert.equal(one.loadable, true);
    assert.match(one.problems.join("\n"), /broken.*no description, skipped/);

    skill(agents, "later", "description: Came later");
    const names = async (msg) => (await c.ask({ type: "skills", ...msg })).skills.map((s) => s.name);
    assert.equal((await names({})).includes("later"), false);
    assert.equal((await names({ reload: true })).includes("later"), true);
    assert.equal((await names({})).includes("later"), true);
    const bodies = [];
    api.reply = (body) => (bodies.push(JSON.stringify(body)), { text: "ok" });
    await c.run("go");
    assert.match(bodies[0], /Came later/);
    assert.equal((await c.ask({ type: "skills", reload: "yes" })).message, '"reload" is true or false');
    await c.close();
  });
});

// The one way for a test to start the real command: no key, address or setting of whoever runs the tests reaches it, and
// it connects to nothing but this machine.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// An empty home keeps the user's own config out of the tests.
process.env.PURE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pure-home-"));

const CLI = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const ONLY_LOOPBACK = new URL("only-loopback.mjs", import.meta.url).href;

/** Variables that say which provider is used, with which key, and by which way: the user's stay out. */
const OURS = /^(ANTHROPIC|OPENAI|PURE)_|_(API_KEY|AUTH_TOKEN|BASE_URL)$|^(HTTPS?|ALL|NO)_PROXY$|^NODE_USE_ENV_PROXY$/i;
/** This machine, and the names that are nobody's (RFC 2606). */
const NOBODYS = /^(127\.0\.0\.1|localhost|.*\.(test|example|invalid))$/;

/**
 * The environment for a pure under test: that of this process without the user's providers, and `own`. Throws when `own`
 * would let it go to a provider's real address: an address elsewhere, one that is undefined (a stub that does not listen
 * yet), or a key without one. "" says that there is none on purpose.
 */
export function pureEnv(own = {}) {
  for (const [name, value] of Object.entries(own)) {
    if (!/_BASE_URL$/i.test(name) || value === "") continue;
    if (value === undefined) throw new Error(`${name} is undefined: does the stub listen yet?`);
    if (URL.canParse(value) && !NOBODYS.test(new URL(value).hostname)) throw new Error(`${name} is not on 127.0.0.1`);
  }
  for (const provider of ["ANTHROPIC", "OPENAI"])
    if (own[`${provider}_API_KEY`] && own[`${provider}_BASE_URL`] === undefined)
      throw new Error(`${provider}_API_KEY needs ${provider}_BASE_URL, on 127.0.0.1`);
  const rest = Object.entries(process.env).filter(([name]) => !OURS.test(name));
  const { PURE_HOME } = process.env;
  return { ...Object.fromEntries(rest), PURE_HOME, ANTHROPIC_CONFIG_DIR: PURE_HOME, NO_COLOR: "1", ...own };
}

const command = (args, { env, nodeArgs = [], ...options }) => [
  process.execPath,
  ["--import", ONLY_LOOPBACK, ...nodeArgs, CLI, ...args],
  { windowsHide: true, ...options, env: pureEnv(env) },
];

/** spawn() of pure with these arguments. `env` is added to pureEnv(), `nodeArgs` go before the script; the rest is spawn's. */
export const startPure = (args, options = {}) => spawn(...command(args, options));

/** The same with spawnSync(), its output as text. */
export const runPure = (args, options = {}) => spawnSync(...command(args, { encoding: "utf8", ...options }));

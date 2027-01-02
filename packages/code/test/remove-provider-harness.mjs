// What the tests of a provider's removal share: pure --rpc with settings and keys of its own.
import fs from "node:fs";
import path from "node:path";
import { client, tmp } from "./cli-harness.mjs";

export const KEY = "typed-secret-0123456789";
export const URL_X = "https://x.example/v1";
export const own = (more = {}) => ({ api: "chat", baseURL: URL_X, keyEnv: "X_API_KEY", model: "m1", ...more });

/** pure --rpc on a machine without credentials but those in these files and in `env`; `args`: more of the command line. */
export async function start({ config, credentials, project, env = {}, args = [] }) {
  const [home, cwd] = [tmp(), tmp()];
  const put = (name, value) => value && fs.writeFileSync(path.join(home, name), JSON.stringify(value));
  put("config.json", config);
  put("credentials.json", credentials);
  if (project) {
    fs.mkdirSync(path.join(cwd, ".pure"));
    fs.writeFileSync(path.join(cwd, ".pure", "config.json"), JSON.stringify(project));
  }
  const none = { ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", ANTHROPIC_BASE_URL: "", ANTHROPIC_CONFIG_DIR: home, ANTHROPIC_PROFILE: "" };
  const c = await client(["-C", cwd, ...args], { PURE_HOME: home, ...none, ...env });
  const read = (name) => (fs.existsSync(path.join(home, name)) ? JSON.parse(fs.readFileSync(path.join(home, name), "utf8")) : undefined);
  const remove = (name) => c.ask({ type: "remove_provider", name });
  const inUse = ({ state }) => [state.provider, state.model];
  const configured = async () => Object.fromEntries((await c.ask({ type: "providers" })).providers.map((p) => [p.name, p.configured]));
  return { c, home, read, remove, inUse, configured };
}

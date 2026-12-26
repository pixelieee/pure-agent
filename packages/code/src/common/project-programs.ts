// Which programs on PATH are the project's own, as those in `node_modules/.bin` under `npm run`.
import fs from "node:fs";
import path from "node:path";
import { inside, projectRoot } from "./repo-root.js";

const WINDOWS = process.platform === "win32";

/** The folders on PATH; undefined when it is not set, or one is not a full path and so is another folder in each directory. */
function pathFolders(env: Record<string, string | undefined>): string[] | undefined {
  if (!WINDOWS) {
    const folders = env.PATH?.split(":"); // an empty entry is the working directory
    return folders?.every((folder) => folder.startsWith("/")) ? folders : undefined;
  }
  const name = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
  // Git's bash leaves an empty entry out, and goes by one in quotes.
  const folders = env[name ?? "PATH"]?.replaceAll('"', "").split(";").filter(Boolean);
  return folders?.every((folder) => /^([a-z]:[\\/]|[\\/]{2})/i.test(folder)) ? folders : undefined;
}

/**
 * A check whether a name on PATH may be a program of the project around `cwd`, or of a `node_modules/.bin` above it, whatever
 * else on PATH has that name; undefined when PATH does not tell.
 */
export function projectPrograms(cwd: string, env: Record<string, string | undefined>): ((name: string) => boolean) | undefined {
  const folders = pathFolders(env);
  if (!folders) return undefined;
  const root = projectRoot(cwd);
  const ofProject = (folder: string) =>
    inside(root, folder) || (/[\\/]node_modules[\\/]\.bin[\\/]?$/i.test(folder) && inside(path.resolve(folder, "../.."), cwd));
  /** Those of the project, by their text or by where they lead. Looked up at the first call: a folder may be on a slow drive. */
  let own: string[] | undefined;
  return (name) => (own ??= folders.filter((folder) => ofProject(folder) || ofProject(real(folder)))).some((folder) => has(folder, name));
}

function real(folder: string): string {
  try {
    return fs.realpathSync.native(folder);
  } catch {
    return folder; // not there
  }
}

/** Whether a folder has a program with this name, whatever its ending. */
function has(folder: string, name: string): boolean {
  try {
    return fs.readdirSync(folder).some((file) => {
      const lower = file.toLowerCase();
      return lower === name || lower.startsWith(`${name}.`);
    });
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

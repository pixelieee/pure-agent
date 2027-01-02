// git as pure itself runs it: with fixed settings, so that neither the user's taste nor the repository changes what it does.
import { execFile } from "node:child_process";
import { envWithoutKeys, resolveProgram } from "@pure-agent/core";

const SET = [
  "core.quotepath=off",
  "diff.noprefix=false",
  "color.ui=false",
  "core.fsmonitor=false",
  "core.hooksPath=/dev/null",
  "log.showSignature=false",
  "status.showUntrackedFiles=normal", // new files are changes too
  "diff.submodule=short", // else a diff by the settings of the submodule
];
const FIXED = ["--no-pager", ...SET.flatMap((s) => ["-c", s])];

/** Variables that point git at another repository than the folder's, or have it read other settings or write another history. */
const ELSEWHERE = new Set(
  [
    ...["DIR", "WORK_TREE", "INDEX_FILE", "COMMON_DIR", "OBJECT_DIRECTORY", "ALTERNATE_OBJECT_DIRECTORIES", "NAMESPACE", "PREFIX"],
    ...["CONFIG", "REFLOG_ACTION"],
  ].map((name) => `GIT_${name}`),
);

/** The environment `env` for a program whose git is to go by the folder it runs in. */
export const byFolder = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !ELSEWHERE.has(name.toUpperCase())));

/**
 * As git(), for the repository that the folder `cwd` is in, whatever the environment says. What git starts gets no keys, and
 * Git LFS fetches nothing: its files are the pointers that the repository has.
 */
export const gitIn = (cwd: string, args: readonly string[], encoding?: BufferEncoding): Promise<string> =>
  git(cwd, args, { env: { ...byFolder(envWithoutKeys()), GIT_LFS_SKIP_SMUDGE: "1" }, encoding });

/**
 * What git prints for `args` in `cwd`: a diff driver, colour or pager doesn't change the text, and reading a change starts no
 * file monitor, hook or signature check that the repository sets up. Nor does it fetch what a partial clone lacks, by a program
 * of the repository's choice. Rejects with what git said, and its exit code in `code` ("ENOENT": there is no git).
 */
export function git(
  cwd: string,
  args: readonly string[],
  { env = process.env, encoding = "utf8" }: { env?: NodeJS.ProcessEnv; encoding?: BufferEncoding } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      resolveProgram("git"),
      [...FIXED, ...args],
      {
        cwd,
        env: { ...env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "none" }, // the second for a git before 2.45
        maxBuffer: 256 * 1024 * 1024,
        encoding,
        windowsHide: true,
      },
      (err, stdout, stderr) =>
        err ? reject(Object.assign(new Error(String(stderr || err.message).trim()), { code: (err as { code?: unknown }).code })) : resolve(stdout),
    );
    child.stdin?.end();
  });
}

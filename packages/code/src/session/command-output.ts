// Where the background commands of a session write what they print: ~/.pure/command-output/, a folder for each
// conversation. What is older than a week is removed.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const KEPT_MS = 7 * 24 * 60 * 60 * 1000;
/** The files that commands write; nothing else in there is touched. */
const OUTPUT = /^sh-[0-9a-z]{4}\.txt$/;

/** Remove the output files in `root` that nothing was written to for `keptMs`, and the folders that are empty then. Never throws. */
export async function pruneCommandOutput(root: string, keptMs = KEPT_MS): Promise<void> {
  const before = Date.now() - keptMs;
  /** What is in a folder; nothing when it is a link, or not there. */
  const entries = async (dir: string): Promise<fs.Dirent[]> => {
    if (!(await fs.promises.lstat(dir)).isDirectory()) return [];
    return fs.promises.readdir(dir, { withFileTypes: true });
  };
  for (const folder of await entries(root).catch(() => [])) {
    if (!folder.isDirectory()) continue;
    const dir = path.join(root, folder.name);
    for (const e of await entries(dir).catch(() => [])) {
      if (!e.isFile() || !OUTPUT.test(e.name)) continue;
      const file = path.join(dir, e.name);
      try {
        if ((await fs.promises.lstat(file)).mtimeMs < before) await fs.promises.unlink(file);
      } catch {
        // Gone already, or in use: a later session tries again.
      }
    }
    await fs.promises.rmdir(dir).catch(() => {}); // not empty: it stays
  }
}

/** The name of a conversation's folder: its id, or one made from the path of its `--session` file. Null when it is not saved. */
export const outputFolder = ({ id, file }: { id: string | null; file?: string }): string | null =>
  id ?? (file ? `file-${createHash("sha256").update(path.resolve(file)).digest("hex").slice(0, 12)}` : null);

/**
 * The folder for the next command's output, for BackgroundCommands: that which `name()` gives for the conversation, or one of this
 * process's own while it has none, which goes when the process ends. Old output is removed now.
 */
export function commandOutput(root: string, name: () => string | null): () => string {
  const own = `unsaved-${randomBytes(6).toString("hex")}`;
  let used = false;
  const remove = () => {
    try {
      fs.rmSync(path.join(root, own), { recursive: true, force: true });
    } catch {
      // In use by something a command left behind: it goes with the old output.
    }
  };
  void pruneCommandOutput(root);
  return () => {
    const saved = name();
    if (saved === null && !used) process.once("exit", remove);
    used ||= saved === null;
    return path.join(root, saved ?? own);
  };
}

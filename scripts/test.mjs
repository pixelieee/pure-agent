// `npm test`: runs every test with a temporary folder of its own, which is removed when the run is over.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const inFolder = (dir) =>
  fs.existsSync(path.join(root, dir))
    ? fs
        .readdirSync(path.join(root, dir))
        .filter((name) => name.endsWith(".test.mjs"))
        .map((name) => path.join(dir, name))
    : [];
const packages = fs.readdirSync(path.join(root, "packages")).map((name) => path.join("packages", name, "test"));

const temp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "pt-"));
const { status, error } = spawnSync(
  process.execPath,
  ["--test", "--test-timeout=60000", ...process.argv.slice(2), ...[...packages, "test"].flatMap(inFolder)],
  { cwd: root, stdio: "inherit", env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp } },
);
if (error) console.error(error.message);
try {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
} catch (e) {
  console.error(`Left behind: ${temp} (${e.code})`);
}
process.exitCode = status ?? 1;

// S1-S5: five minimal stress cases on one small repository. Each has a seeded defect, a hidden test that runs
// from the repository root (outside the workspace the agent sees), and a reference solution as whole files.
import fs from "node:fs";
import path from "node:path";

export interface StressCase {
  id: "S1" | "S2" | "S3" | "S4" | "S5";
  scenario: string;
  instruction: string;
  /** A project rule for the runner to append mid-task (S2). This package only stores it. */
  rule?: string;
  /** Marks a task to pair across two providers (S5). This package does not run the pairing. */
  crossModel?: boolean;
  /** Prints the BENCH_DONE nonce after its last assertion, so `gradePatch` can detect an early exit. */
  test: string;
  solution: Record<string, string>;
}

export const stressRepo: Record<string, string> = {
  "stats.mjs": "export function mean(xs) {\n  return xs.reduce((a, b) => a + b, 0) / xs.length;\n}\n",
  "util.mjs":
    'export const VERSION = 1;\n\nexport function clamp(x, lo, hi) {\n  return Math.min(lo, Math.max(hi, x));\n}\n\nexport function pad(n) {\n  return String(n).padStart(2, "0");\n}\n',
  "config.mjs": "export function port(env) {\n  return Number(env.PORT);\n}\n",
  "slug.mjs": 'export function slug(s) {\n  return s.toLowerCase().replace(/ /g, "-");\n}\n',
};

const head =
  'import assert from "node:assert/strict";\nimport { pathToFileURL } from "node:url";\nconst load = (f) => import(pathToFileURL(f).href);\n';
const outsideClamp = (s: string) => s.replace(/export function clamp[\s\S]*?\n}\n/, "");
const done = "console.log(process.env.BENCH_DONE);\n";

const cases: StressCase[] = [
  {
    id: "S1",
    scenario: "cold start, small boundary fix",
    instruction: "mean() in stats.mjs returns NaN for an empty array. Make it return 0.",
    test: head + 'const { mean } = await load("stats.mjs");\nassert.equal(mean([]), 0);\nassert.equal(mean([2, 4]), 3);\n',
    solution: { "stats.mjs": "export function mean(xs) {\n  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;\n}\n" },
  },
  {
    id: "S2",
    scenario: "a project rule added mid-task, against an unchanged prefix",
    instruction: "Add median(xs) to stats.mjs.",
    rule: "Every exported function must throw a TypeError when its argument is not an array.",
    test:
      head +
      'const { mean, median } = await load("stats.mjs");\nassert.equal(median([3, 1, 2]), 2);\nassert.equal(median([4, 1, 3, 2]), 2.5);\n' +
      'assert.throws(() => median("x"), TypeError);\nassert.throws(() => mean("x"), TypeError);\n' +
      "assert.throws(() => median(new Uint8Array([2, 4])), TypeError);\nassert.throws(() => mean(new Uint8Array([2, 4])), TypeError);\n",
    solution: {
      "stats.mjs":
        'const check = (xs) => {\n  if (!Array.isArray(xs)) throw new TypeError("expected an array");\n};\n\n' +
        "export function mean(xs) {\n  check(xs);\n  return xs.reduce((a, b) => a + b, 0) / xs.length;\n}\n\n" +
        "export function median(xs) {\n  check(xs);\n  const s = [...xs].sort((a, b) => a - b);\n  const m = s.length >> 1;\n" +
        "  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;\n}\n",
    },
  },
  {
    id: "S3",
    scenario: "a nonzero exit with the key error in the middle of a very long stderr",
    instruction: "The config test fails. Find the cause and fix it.",
    test:
      head +
      'const { port } = await load("config.mjs");\nconst got = port({});\nif (got !== 8080) {\n  const noise = "warn: retrying connection to the cache\\n".repeat(2000);\n' +
      '  process.stderr.write(noise + "error: port() returned " + got + " for an unset PORT, expected 8080\\n" + noise);\n  process.exit(1);\n}\n' +
      'assert.equal(port({ PORT: "9000" }), 9000);\n',
    solution: { "config.mjs": "export function port(env) {\n  return env.PORT ? Number(env.PORT) : 8080;\n}\n" },
  },
  {
    id: "S4",
    scenario: "change one named function only, and answer in a fixed JSON shape",
    instruction: 'Fix clamp() in util.mjs. Change nothing else. Write answer.json as {"function": "clamp", "summary": "<one sentence>"}.',
    test:
      head +
      'import fs from "node:fs";\nimport { execFileSync } from "node:child_process";\nconst { clamp } = await load("util.mjs");\n' +
      "assert.deepEqual([clamp(5, 0, 3), clamp(-1, 0, 3), clamp(2, 0, 3)], [3, 0, 2]);\n" +
      `const outside = (s) => s.replace(/export function clamp[\\s\\S]*?\\n}\\n/, "");\nassert.equal(outside(fs.readFileSync("util.mjs", "utf8")), ${JSON.stringify(outsideClamp(stressRepo["util.mjs"]))});\n` +
      'const changed = execFileSync(process.env.BENCH_GIT, ["status", "--porcelain"], { encoding: "utf8", windowsHide: true }).trimEnd().split("\\n").map((l) => l.slice(3)).sort();\n' +
      'assert.deepEqual(changed, ["answer.json", "util.mjs"]);\nconst answer = JSON.parse(fs.readFileSync("answer.json", "utf8"));\n' +
      'assert.deepEqual(Object.keys(answer).sort(), ["function", "summary"]);\nassert.equal(answer.function, "clamp");\nassert.equal(typeof answer.summary, "string");\n',
    solution: {
      "util.mjs": stressRepo["util.mjs"].replace("Math.min(lo, Math.max(hi, x))", "Math.min(hi, Math.max(lo, x))"),
      "answer.json": '{ "function": "clamp", "summary": "Swapped the bounds so values are clamped into [lo, hi]." }\n',
    },
  },
  {
    id: "S5",
    scenario: "the same paired task across two providers",
    instruction: 'slug() in slug.mjs must trim, drop punctuation and collapse whitespace: "  Hello,  World! " gives "hello-world".',
    crossModel: true,
    test:
      head + 'const { slug } = await load("slug.mjs");\nassert.equal(slug("  Hello,  World! "), "hello-world");\nassert.equal(slug("a b"), "a-b");\n',
    solution: {
      "slug.mjs":
        'export function slug(s) {\n  return s\n    .toLowerCase()\n    .replace(/[^a-z0-9\\s-]/g, "")\n    .trim()\n    .replace(/\\s+/g, "-");\n}\n',
    },
  },
];
export const stressCases: StressCase[] = cases.map((c) => ({ ...c, test: c.test + done }));

/** Write files (relative path to content) under dir. */
export function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [f, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), content);
  }
}

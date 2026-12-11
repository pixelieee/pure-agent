// Prints the contrast of every text colour of the palette where it is drawn (theme.ts CONTRAST_RULES),
// worst first, and exits 1 if any pair is under its minimum. Run after a build:
//
//   node packages/tui/scripts/contrast.mjs [--all]
//
// Without --all only the pairs within 20% of their minimum are listed.
import { contrastReport } from "../dist/index.js";

const all = process.argv.includes("--all");
const rows = contrastReport();
const shown = all ? rows : rows.filter((r) => r.ratio < r.min * 1.2);
const pad = (s, n) => String(s).padEnd(n);
for (const r of shown)
  console.log(
    `${r.ratio < r.min ? "FAIL" : "ok  "}  ${pad(r.theme, 6)}${pad(r.fg, 14)}on ${pad(r.on, 14)}${r.ratio.toFixed(2).padStart(6)}  (min ${r.min})`,
  );
const failed = rows.filter((r) => r.ratio < r.min);
console.log(
  `${rows.length} pairs, ${failed.length} under the minimum; closest to its minimum: ${rows[0].theme} ${rows[0].fg} on ${rows[0].on}, ${rows[0].ratio.toFixed(2)} (min ${rows[0].min})`,
);
process.exit(failed.length ? 1 : 0);

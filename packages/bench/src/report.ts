// A single self-contained HTML page: tasks × models, scores, and artifacts side by side
// (so a pelican-on-a-bicycle SVG from each model can be compared at a glance).
import path from "node:path";
import type { Artifact, TrialResult } from "./common.js";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function preview(a: Artifact, trialHref: string): string {
  const ext = a.path.split(".").pop()?.toLowerCase();
  const href = `${trialHref}/artifacts/${a.path}`;
  if (ext === "svg" && a.content)
    return `<img class="art" alt="${esc(a.path)}" src="data:image/svg+xml;base64,${Buffer.from(a.content).toString("base64")}">`;
  if ((ext === "html" || ext === "htm") && a.content) return `<iframe class="art" sandbox="allow-scripts" srcdoc="${esc(a.content)}"></iframe>`;
  if (["png", "jpg", "jpeg", "gif", "webp"].includes(ext ?? "")) return `<img class="art" alt="${esc(a.path)}" src="${esc(href)}">`;
  return `<a href="${esc(href)}">${esc(a.path)}</a>`;
}

export function renderReport(results: TrialResult[], outDir?: string): string {
  const models = [...new Set(results.map((r) => `${r.model} · ${r.effort}`))];
  const tasks = [...new Set(results.map((r) => r.task))];
  // Links relative to the report, which sits in outDir; trial dirs may have been given relative or absolute.
  const rel = (dir: string) => (outDir ? path.relative(outDir, path.resolve(dir)) : dir).replace(/\\/g, "/");

  const summary = models
    .map((m) => {
      const rs = results.filter((r) => `${r.model} · ${r.effort}` === m);
      const scored = rs.filter((r) => r.score !== null);
      const mean = scored.length ? scored.reduce((s, r) => s + r.score!, 0) / scored.length : null;
      const tokens = rs.reduce((s, r) => s + r.usage.outputTokens, 0);
      return `<tr><td>${esc(m)}</td><td>${mean === null ? "—" : (mean * 100).toFixed(1) + "%"}</td><td>${scored.filter((r) => r.passed).length}/${scored.length}</td><td>${rs.filter((r) => r.error).length}</td><td>${tokens.toLocaleString()}</td></tr>`;
    })
    .join("");

  const cell = (r: TrialResult) => {
    const status = r.error ? "err" : r.score === null ? "na" : r.passed ? "pass" : "fail";
    const score = r.error ? "error" : r.score === null ? "ungraded" : (r.score * 100).toFixed(0) + "%";
    return `<div class="trial ${status}">
  <div class="meta"><b>${score}</b> · ${r.turns} turns · ${(r.durationMs / 1000).toFixed(0)}s · out ${r.usage.outputTokens.toLocaleString()} · <a href="${esc(rel(r.dir))}/log.jsonl">log</a></div>
  ${r.artifacts.map((a) => preview(a, rel(r.dir))).join("")}
  ${r.error ? `<pre class="err">${esc(r.error)}</pre>` : ""}
  ${r.note ? `<details><summary>grading</summary><pre>${esc(r.note)}</pre></details>` : ""}
  ${r.final ? `<details><summary>final message</summary><pre>${esc(r.final)}</pre></details>` : ""}
</div>`;
  };

  const grid = tasks
    .map(
      (t) =>
        `<h2>${esc(t)}</h2><div class="row">${models
          .map(
            (m) =>
              `<div class="col"><h3>${esc(m)}</h3>${results
                .filter((r) => r.task === t && `${r.model} · ${r.effort}` === m)
                .map(cell)
                .join("")}</div>`,
          )
          .join("")}</div>`,
    )
    .join("");

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>pure-bench report</title>
<style>
:root{color-scheme:light dark;--fg:#1a1a1a;--mut:#777;--bd:#ddd;--bg:#fff;--ok:#2f8f4e;--bad:#c4413b}
@media(prefers-color-scheme:dark){:root{--fg:#eee;--mut:#999;--bd:#333;--bg:#151515}}
body{font:14px/1.5 ui-sans-serif,system-ui,sans-serif;color:var(--fg);background:var(--bg);margin:2rem auto;max-width:1400px;padding:0 1rem}
table{border-collapse:collapse;margin-bottom:2rem}td,th{border-bottom:1px solid var(--bd);padding:.35rem .9rem;text-align:left}
.row{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:1rem}
h2{margin-top:2.5rem;border-bottom:1px solid var(--bd)}h3{font-size:13px;color:var(--mut);font-weight:600}
.trial{border:1px solid var(--bd);border-left:4px solid var(--mut);border-radius:6px;padding:.6rem;margin-bottom:.8rem}
.trial.pass{border-left-color:var(--ok)}.trial.fail,.trial.err{border-left-color:var(--bad)}
.meta{font-size:12px;color:var(--mut);margin-bottom:.4rem}.meta b{color:var(--fg)}
.art{width:100%;max-height:360px;object-fit:contain;background:#fff;border:1px solid var(--bd);border-radius:4px;display:block;margin:.3rem 0}
iframe.art{height:360px}
pre{white-space:pre-wrap;font-size:12px;max-height:300px;overflow:auto}.err{color:var(--bad)}
</style></head><body>
<h1>pure-bench</h1>
<p style="color:var(--mut)">${results.length} trials · ${tasks.length} tasks · ${models.length} model configurations · ${new Date().toISOString()}</p>
<table><tr><th>model</th><th>mean score</th><th>passed</th><th>errors</th><th>output tokens</th></tr>${summary}</table>
${grid}
</body></html>`;
}

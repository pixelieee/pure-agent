#!/usr/bin/env node
// One file that installs pure without the @pure-agent packages being on npm:
//
//   npm run build && node scripts/standalone.mjs [out-dir]   writes <out-dir>/pure-<version>.tgz (default dist-standalone)
//   npm install -g ./dist-standalone/pure-<version>.tgz       or the same file from a GitHub Release URL
//
// It is @pure-agent/code as npm would pack it, with everything it needs bundled inside (bundleDependencies):
// the workspace packages, and every third-party package they need at run time, at any depth, exactly as
// package-lock.json pins it. Those are copied from node_modules (npm ci first), each checked against the lock;
// nothing is fetched, so what ships is what the tests ran against.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const rootPkg = readJson(path.join(root, "package.json"));
const workspaces = new Map(
  rootPkg.workspaces.map((dir) => {
    const pkg = readJson(path.join(root, dir, "package.json"));
    return [pkg.name, { dir: path.join(root, dir), pkg }];
  }),
);
const PRODUCT = "@pure-agent/code";

function die(msg) {
  console.error(`standalone: ${msg}`);
  process.exit(1);
}

// On Windows npm is a .cmd that needs a shell: run its CLI with this node instead.
const npmCli = process.env.npm_execpath ?? path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
/** What `npm pack --json` may print: it lists every file, which is more than node's own limit of 1 MB. */
const MAX_OUTPUT = 1 << 26;
const npm = (args, cwd) =>
  process.platform === "win32"
    ? execFileSync(process.execPath, [npmCli, ...args], { cwd, encoding: "utf8", maxBuffer: MAX_OUTPUT })
    : execFileSync("npm", args, { cwd, encoding: "utf8", maxBuffer: MAX_OUTPUT });

/** Unpack an npm tarball (gzip, ustar, pax paths) into `into`, without its leading `package/`. */
function untgz(file, into) {
  const tar = zlib.gunzipSync(fs.readFileSync(file));
  const field = (b, at, len) =>
    b
      .subarray(at, at + len)
      .toString("utf8")
      .replace(/\0.*$/s, "");
  let pax;
  for (let at = 0; at + 512 <= tar.length; ) {
    const h = tar.subarray(at, at + 512);
    if (h.every((x) => x === 0)) break;
    const size = Number.parseInt(field(h, 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(h[156] || 48);
    const body = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      pax = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString("utf8"))?.[1];
      continue;
    }
    const prefix = field(h, 345, 155);
    const name = pax ?? (prefix ? `${prefix}/${field(h, 0, 100)}` : field(h, 0, 100));
    pax = undefined;
    if (type !== "0" && type !== "5") continue;
    const rel = name.replace(/^package\//, "");
    const dest = path.resolve(into, rel);
    if (!dest.startsWith(path.resolve(into) + path.sep)) die(`${file}: ${name} is outside the package`);
    if (type === "5") fs.mkdirSync(dest, { recursive: true });
    else {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, body, { mode: Number.parseInt(field(h, 100, 8).trim() || "644", 8) & 0o777 });
    }
  }
}

/** npm pack a directory into `dest` and unpack it into `into`. */
function packInto(dir, dest, into) {
  const [info] = JSON.parse(npm(["pack", "--json", "--pack-destination", dest], dir));
  fs.mkdirSync(into, { recursive: true });
  untgz(path.join(dest, info.filename), into);
}

/**
 * The third-party packages the given workspace folders need at run time, at any depth: [lock path, version],
 * found as Node finds them (the nearest node_modules up from the one that asks), so a nested version stays nested.
 * Dependencies, optional ones and peers count; a missing optional one or optional peer is left out.
 */
function closure(lock, starts) {
  const found = new Map();
  const resolve = (from, name) => {
    const parts = from ? from.split("/") : [];
    for (let i = parts.length; i >= 0; i--) {
      if (parts[i - 1] === "node_modules") continue; // Node looks in x/node_modules, never in node_modules/node_modules
      const at = [...parts.slice(0, i), "node_modules", name].join("/");
      if (lock[at]) return at;
    }
    return undefined;
  };
  const walk = (at) => {
    const entry = lock[at];
    const meta = Object.entries(entry.peerDependenciesMeta ?? {});
    const optional = new Set([...Object.keys(entry.optionalDependencies ?? {}), ...meta.filter(([, m]) => m.optional).map(([name]) => name)]);
    const needs = { ...entry.dependencies, ...entry.optionalDependencies, ...entry.peerDependencies };
    for (const name of Object.keys(needs)) {
      if (workspaces.has(name)) continue;
      const dep = resolve(at, name);
      if (!dep) {
        if (optional.has(name)) continue;
        die(`${name}, needed by ${at || "the root"}, is not in package-lock.json`);
      }
      if (lock[dep].link) die(`${dep} is a link, not a package to bundle`);
      if (!dep.startsWith("node_modules/")) die(`${dep} is installed inside a workspace folder; the bundle has one node_modules`);
      if (found.has(dep)) continue;
      found.set(dep, lock[dep].version);
      walk(dep);
    }
  };
  for (const start of starts) walk(start.split(path.sep).join("/"));
  return [...found].sort(([a], [b]) => a.localeCompare(b));
}

const product = workspaces.get(PRODUCT) ?? die(`no workspace package ${PRODUCT}`);
for (const { dir } of workspaces.values()) {
  if (!fs.existsSync(path.join(dir, "dist"))) die(`${path.relative(root, dir)} has no dist: run npm run build first`);
}

// The workspace packages the product needs, at any depth.
const bundled = [];
const visit = (name) => {
  for (const dep of Object.keys(workspaces.get(name).pkg.dependencies ?? {})) {
    if (workspaces.has(dep) && !bundled.includes(dep)) {
      bundled.push(dep);
      visit(dep);
    }
  }
};
visit(PRODUCT);

const work = fs.mkdtempSync(path.join(os.tmpdir(), "pure-standalone-"));
try {
  const tarballs = path.join(work, "tarballs");
  const stage = path.join(work, "stage");
  const manifestFile = path.join(stage, "package.json");
  fs.mkdirSync(tarballs);
  packInto(product.dir, tarballs, stage);
  const manifest = readJson(manifestFile);

  // The third-party packages, bundled too: npm counts a dependency of a bundled package as part of the bundle
  // and would not fetch it, so the file holds everything and installs without the registry.
  const lock = readJson(path.join(root, "package-lock.json")).packages;
  const third = {};
  for (const name of [PRODUCT, ...bundled]) {
    for (const dep of Object.keys(workspaces.get(name).pkg.dependencies ?? {})) {
      if (!workspaces.has(dep)) third[dep] = (lock[`node_modules/${dep}`] ?? die(`${dep} is not in package-lock.json`)).version;
    }
  }
  const starts = [PRODUCT, ...bundled].map((name) => path.relative(root, workspaces.get(name).dir));
  for (const [at, version] of closure(lock, starts)) {
    const from = path.join(root, at);
    const installed = fs.existsSync(path.join(from, "package.json")) ? readJson(path.join(from, "package.json")).version : undefined;
    if (installed !== version) die(`${at} is ${installed ?? "not installed"}, package-lock.json has ${version}: run npm ci first`);
    // Its own node_modules are entries of their own, copied if they are needed.
    fs.cpSync(from, path.join(stage, at), { recursive: true, filter: (p) => path.relative(from, p).split(path.sep)[0] !== "node_modules" });
  }
  for (const name of bundled) packInto(workspaces.get(name).dir, tarballs, path.join(stage, "node_modules", ...name.split("/")));

  manifest.dependencies = Object.fromEntries(Object.entries({ ...manifest.dependencies, ...third }).sort(([a], [b]) => a.localeCompare(b)));
  manifest.bundleDependencies = Object.keys(manifest.dependencies);
  fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);

  const out = path.resolve(process.argv[2] ?? path.join(root, "dist-standalone"));
  fs.mkdirSync(out, { recursive: true });
  const [info] = JSON.parse(npm(["pack", "--json", "--pack-destination", work], stage));
  const file = path.join(out, `pure-${manifest.version}.tgz`);
  fs.copyFileSync(path.join(work, info.filename), file);
  console.log(`${path.relative(process.cwd(), file) || file}  ${(info.size / 1024).toFixed(0)} kB, bundles ${bundled.join(", ")}`);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}

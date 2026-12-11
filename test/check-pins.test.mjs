import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { findUnpinned } from "../scripts/check-pins.mjs";

const SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1";
const DIGEST = `sha256:${"a".repeat(64)}`;
const values = (yaml) => findUnpinned(yaml).map((b) => b.value);
const SCRIPT = fileURLToPath(new URL("../scripts/check-pins.mjs", import.meta.url));

/** Runs the checker as CI does, in a throwaway repo made of `files` ({ relative path: text }). */
function runInRepo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "check-pins-"));
  try {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), text);
    }
    const r = spawnSync(process.execPath, [SCRIPT], { cwd: root, encoding: "utf8" });
    return { status: r.status, out: r.stdout + r.stderr };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("check-pins", () => {
  test("accepts commit SHAs, local actions and digest-pinned images", () => {
    const yaml = `
jobs:
  a:
    steps:
      - uses: actions/checkout@${SHA} # v7
      - uses: owner/repo/sub/path@${SHA}
      - uses: ./.github/actions/local
      - uses: docker://alpine@sha256:${"a".repeat(64)}
  b:
    uses: owner/repo/.github/workflows/x.yml@${SHA}
`;
    assert.deepEqual(values(yaml), []);
  });

  test("flags tags and branches however the YAML is written", () => {
    const yaml = `
jobs:
  a:
    steps:
      - uses:  actions/checkout@v4
      - {uses: foo/bar@main}
      - uses:
          foo/next-line@v1
      - "uses": foo/quoted-key@v1
      - 'uses' : foo/single@v1
      - uses: docker://alpine:3
      - uses: foo/no-ref
  b:
    uses: owner/repo/.github/workflows/x.yml@main
`;
    assert.deepEqual(values(yaml), [
      "actions/checkout@v4",
      "foo/bar@main",
      "foo/next-line@v1",
      "foo/quoted-key@v1",
      "foo/single@v1",
      "docker://alpine:3",
      "foo/no-ref",
      "owner/repo/.github/workflows/x.yml@main",
    ]);
  });

  test("follows aliases, and an empty uses is not a pin", () => {
    const yaml = `
x: &step
  uses: foo/aliased@v1
jobs:
  a:
    steps:
      - *step
      - uses:
`;
    assert.deepEqual(values(yaml), ["foo/aliased@v1", "(empty)"]);
  });

  test("resolves aliases used as keys and as values", () => {
    const yaml = `
jobs:
  a:
    steps:
      - &k uses: &pinned foo/good@${SHA}
      - *k : foo/bad@v1
      - uses: *pinned
`;
    assert.deepEqual(values(yaml), ["foo/bad@v1"]);
  });

  test("step inputs named uses are not action references", () => {
    const yaml = `
jobs:
  a:
    steps:
      - uses: actions/checkout@${SHA}
        with:
          uses: some-input-value
`;
    assert.deepEqual(values(yaml), []);
  });

  test("ignores the word uses: in scripts, names and comments", () => {
    const yaml = `
jobs:
  a:
    name: "Bump uses: in docs"
    steps:
      - run: |
          echo "uses: x@v1"
          grep -r 'uses: y@v1' .
      - uses: actions/checkout@${SHA} # uses: z@v1
`;
    assert.deepEqual(values(yaml), []);
  });

  test("requires a digest for job containers and service images", () => {
    const workflow = `
jobs:
  a:
    container: node:22
    services:
      db:
        image: postgres:17
      cache:
        image: redis@sha256:short
      ok:
        image: postgres@${DIGEST}
    steps:
      - uses: docker://alpine:3
  b:
    container:
      image: ghcr.io/owner/img:latest
  c:
    container: \${{ matrix.image }}
  d:
    container: node:22@${DIGEST}
    env:
      container: not-an-image
      image: not-an-image
  e:
    container:
      image: ghcr.io/owner/img@${DIGEST}
`;
    assert.deepEqual(values(workflow).sort(), [
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, not a template
      "${{ matrix.image }}",
      "docker://alpine:3",
      "ghcr.io/owner/img:latest",
      "node:22",
      "postgres:17",
      "redis@sha256:short",
    ]);
  });

  test("requires a digest for a Docker action's docker:// image, not its Dockerfile", () => {
    const action = (image) => values(`runs:\n  using: docker\n  image: ${image}\n`);
    assert.deepEqual(action("docker://ghcr.io/owner/img:v1"), ["docker://ghcr.io/owner/img:v1"]);
    assert.deepEqual(action(`docker://alpine@${DIGEST}`), []);
    assert.deepEqual(action("Dockerfile"), []);
  });

  test("follows local actions and flags the unpinned actions inside them", () => {
    const r = runInRepo({
      ".github/workflows/ci.yml": "jobs:\n  a:\n    steps:\n      - uses: ./.github/actions/outer\n",
      ".github/actions/outer/action.yml": "runs:\n  using: composite\n  steps:\n    - uses: ./tools/inner\n",
      "tools/inner/action.yml": "runs:\n  using: composite\n  steps:\n    - uses: foo/unpinned@v1\n",
    });
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /tools[\\/]inner[\\/]action\.yml:4: foo\/unpinned@v1/);
  });

  test("a local action without action.yml or action.yaml fails", () => {
    const r = runInRepo({
      ".github/workflows/ci.yml": `jobs:
  a:
    steps:
      - uses: ./tools/yml
      - uses: ./tools/yaml
      - uses: ./tools/missing
  b:
    uses: ./.github/workflows/reuse.yml
`,
      ".github/workflows/reuse.yml": `on: workflow_call\njobs:\n  r:\n    steps:\n      - uses: foo/bar@${SHA}\n`,
      "tools/yml/action.yml": "runs:\n  using: composite\n  steps: []\n",
      "tools/yaml/action.yaml": "runs:\n  using: composite\n  steps: []\n",
      "tools/missing/README.md": "no action file here\n",
    });
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /\.\/tools\/missing: no action\.yml or action\.yaml/);
    assert.doesNotMatch(r.out, /tools\/ya?ml:|reuse\.yml:/);
  });
});

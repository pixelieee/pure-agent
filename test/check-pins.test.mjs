import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { findUnpinned } from "../scripts/check-pins.mjs";

const SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1";
const values = (yaml) => findUnpinned(yaml).map((b) => b.value);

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
});

# Changelog

All notable changes to `@pure-agent/bench` (the `pure-bench` command) are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Integrity checks for graded runs: sealed verifier files, patch replay on a clean base, a frozen manifest, an
  isolated scorer, a leak breaker, counterfactual probes and a score jump audit; and the S1-S5 stress cases.

### Changed

- `docker` is looked up on PATH only.

## [0.1.0] - 2026-12-17

### Added

- `pure-bench cases`: case folders with `instruction.md`, `case.toml` and a starting workspace; command,
  model and human graders; artifacts; an HTML report and `results.json` (#19).
- Credential-like variables are withheld from cases unless the case asks for them and the user passes
  `--pass-secret` (#19).
- `pure-bench swebench` and `pure-bench harbor`, on a Docker executor that runs every tool inside a
  container (#20).

### Fixed

- A resumed `pure-bench swebench` run keeps the earlier rows of `results.json`, one per instance, instead
  of overwriting it with only the newly run instances (#114).
- `pure-bench harbor` keeps artifacts that share a file name apart: each is staged under `artifacts/` at
  its container path, and a separate verifier gets each one back with its own contents (#115).

# Changelog

All notable changes to `@pure-agent/bench` (the `pure-bench` command) are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package will follow
[Semantic Versioning](https://semver.org/) from its first release.

## [Unreleased]

Not yet published.

### Added

- `pure-bench cases`: case folders with `instruction.md`, `case.toml` and a starting workspace; command,
  model and human graders; artifacts; an HTML report and `results.json` (#19).
- Credential-like variables are withheld from cases unless the case asks for them and the user passes
  `--pass-secret` (#19).
- `pure-bench swebench` and `pure-bench harbor`, on a Docker executor that runs every tool inside a
  container (#20).

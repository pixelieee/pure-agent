# Changelog

All notable changes to `@pure-agent/team` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed

- `parallel` and `race` run at most 4 agents at once (`maxConcurrent` changes it). They used to start every task
  at once, however many there were.

## [0.1.0] - 2026-12-17

### Added

- `team`, `parallel`, `pipeline`, `race` and `review`: lead and members, the same agent on many tasks, steps
  in sequence, first to finish wins, and a worker/reviewer loop (#7).

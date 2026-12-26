# Releasing

Every package carries the same version, and all of them are released together. A release is a commit that
sets the version, plus a tag `vX.Y.Z` on that commit. Versions follow [SemVer](https://semver.org/); before
1.0, a minor version may break the API.

## Cut a release

1. On a branch from `main`, set the version:

   ```sh
   node scripts/release.mjs version 0.2.0
   ```

   This sets `version` in every `package.json`, the pins between the packages and `package-lock.json`, and
   turns each changelog's `## [Unreleased]` section into `## [0.2.0] - <today>`, leaving an empty
   `## [Unreleased]` above it.
2. Read the notes the release will have: `node scripts/release.mjs notes 0.2.0`. Fix the changelogs if
   something is missing or unclear.
3. Commit as `chore(release): v0.2.0`, open a pull request, and merge it when CI is green.
4. Tag the merge commit on `main` and push the tag:

   ```sh
   git tag v0.2.0 <commit> && git push origin v0.2.0
   ```

The [release workflow](.github/workflows/release.yml) then:

- checks that the tag matches every package, pin and changelog, and that the commit is on `main`;
- runs `npm run check` and `npm test`;
- creates the GitHub Release, with notes taken from the changelogs and `pure.tgz` attached: pure in one file,
  installed with `npm install -g <its URL>` (see below). The name is the same in every release, so
  `releases/latest/download/pure.tgz`, the README's install line, always gives the newest;
- when the repository variable `NPM_PUBLISH` is `true`, publishes the packages to npm in dependency order,
  with provenance, skipping any already published (so a failed run can be re-run).

A version with a pre-release part, such as `0.2.0-next.1`, goes to npm's `next` tag and is marked as a
pre-release on GitHub.

## The one-file install

`node scripts/standalone.mjs [out-dir]`, after `npm ci` and `npm run build`, writes `pure-X.Y.Z.tgz` (default
`dist-standalone/`): `@pure-agent/code` with the workspace packages it uses and every third-party package they
need at run time, at any depth, bundled inside. Those are copied from `node_modules` exactly as
`package-lock.json` pins them (a version that differs stops it), so the file holds what the tests ran against;
building it fetches nothing. It installs offline and needs nothing from npm, so a
release does not wait for the npm organization. CI builds it and installs it into an empty prefix on Linux
and Windows on every pull request.

## One-time setup

npm is optional. To publish there as well, signed in to npm with two-factor authentication:

- Create the organization `pure-agent`, which owns the `@pure-agent` scope.
- Take every package name by publishing a placeholder version by hand. Do `pure-harness` first: it is outside the
  scope, so until then anyone can take it. A release stops if the package on npm belongs to someone else.
- Set up [trusted publishing](https://docs.npmjs.com/trusted-publishers) on each package: repository
  `pixelieee/pure-agent`, workflow `release.yml`, environment `release`. The workflow then needs no npm token. Don't make
  one: npm [ends direct publishing](https://github.blog/changelog/2026-07-08-npm-install-time-security-and-gat-bypass2fa-deprecation/)
  with tokens that skip two-factor authentication in early 2027.
- Create the GitHub environment `release` and limit it to tags `v*`.
- Set the repository variable `NPM_PUBLISH` to `true`.

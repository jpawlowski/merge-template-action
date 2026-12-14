# Contributing

Open an issue first for anything larger than a small fix.

- `mise install` brings the pinned tools; `prek install --git-dir .git` sets up the git hooks, which scan for secrets
  on commit and run `script/check` before a push.
- `script/check` lints and runs the tests; `script/check test` runs the tests alone.
- Branch from `main` and open a pull request. The title is a
  [Conventional Commit](https://www.conventionalcommits.org/) subject, because pull requests are squash-merged and
  releases are built from those subjects.

## Releases

Every push to `main` updates a release pull request. Merging it publishes `vX.Y.Z` with its notes and moves `vX.Y` and
`vX`. A breaking change carries `!` in its title and makes a new major version.

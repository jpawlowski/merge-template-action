# Merge Template Updates

[![CI](https://github.com/jpawlowski/merge-template-action/actions/workflows/ci.yml/badge.svg)](https://github.com/jpawlowski/merge-template-action/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/jpawlowski/merge-template-action)](https://github.com/jpawlowski/merge-template-action/releases)
[![License](https://img.shields.io/github/license/jpawlowski/merge-template-action)](LICENSE)

Bring a template repository's updates into a repository made from it, without losing your own changes. Each file is
merged three-way against the template commit you last took over: what only the template changed is updated, what only
you changed stays, what both changed is merged or shown as a conflict, and deletions on either side are kept.

- Your changes to the template's files survive. A conflict is shown, never resolved in the template's favour.
- Deletions arrive, and files you deleted stay deleted.
- The template's names can be replaced with yours, in file contents and in paths.
- Reads `.templatesyncignore` the way actions-template-sync does, and takes over from it without a manual step.
- No dependencies.

## Usage

```yaml
on:
  schedule:
    - cron: "0 7 * * 1"
  workflow_dispatch:

permissions: {}

jobs:
  template:
    runs-on: ubuntu-latest
    permissions:
      contents: write
      pull-requests: write
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: jpawlowski/merge-template-action@v1.0.0 # x-release-please-version
        with:
          template: owner/template
          hold: .github/workflows/
```

Try it first with `dry-run: "true"`: the job summary lists what the merge would do, and nothing is pushed.

The workflow's own `GITHUB_TOKEN` has two limits here. It may not change files under `.github/workflows/`, which is
why the example holds them back. And a pull request it opens starts no workflow, so your checks do not run on it until
someone pushes to the branch. A GitHub App token, or a fine-grained token with write access to contents, pull requests
and workflows, lifts both: pass it as `github-token` and drop `hold`.

The template has to be readable without a token: a public repository, or a clone URL that carries its own access.

## What a run does

1. Fetches the template branch and finds the **base**, the template commit this repository last took over.
2. Compares every file in three versions: the base, this repository, and the template now. The template's two
   versions first get this repository's names, where a [replacements file](#your-own-names) gives them.
3. Builds one commit on top of the checked-out branch with the result and the new [record](#the-record), and pushes it
   to `chore/template-sync`. The working tree is not touched.
4. Opens a pull request for it, or updates the open one. While files carry conflict markers, it is a draft.

| This repository          | The template         | Result                                           |
| ------------------------ | -------------------- | ------------------------------------------------ |
| unchanged since the base | changed              | the template's version                           |
| changed                  | unchanged            | yours                                            |
| changed                  | changed              | merged line by line, or a conflict               |
| unchanged                | deleted              | deleted                                          |
| changed                  | deleted              | kept, listed under "Needs a look"                |
| deleted                  | unchanged or changed | stays deleted; listed if the template changed it |
| absent                   | added                | added                                            |

A conflict in a binary file, a symlink or a submodule keeps your version and is listed. Files that
`.templatesyncignore` names are left alone on both sides.

### The branch

The action rebuilds `chore/template-sync` on every run, as long as the newest commit on it is its own. Push a commit
of your own to it, to resolve a conflict for example, and later runs leave the branch alone; the pull request gets a
comment when the template moves on. Merge the pull request with squash or a merge commit: either way the record lands
on your branch, and the next run starts from there.

A pull request you close without merging is not opened again for the same template commit. The next template commit
offers everything again, what you declined included.

### The record

`.templatesync.json` holds the template commit the last merged pull request took over:

```json
{
  "commit": "3db25095196322f5039c68c7eb9c308495a85732",
  "held": { ".github/workflows/": "ff887413afebf6f191db1825b7dceb699c8da550" }
}
```

`held` lists what `hold` kept back, with the older base those paths were last merged against. A later run without
`hold` merges them from there, so the template's changes to them arrive as the template's and are not mistaken for
yours. Do not edit the record by hand; set `base` for a single run instead.

### The first run

Without a record, the base is found once, in this order:

1. The `base` input.
2. The last merged pull request of
   [actions-template-sync](https://github.com/AndreasAugustin/actions-template-sync): its branch,
   `chore/template_sync_<commit>`, names the template commit.
3. The template commit whose files are exactly those of this repository's first commit, which is what "Use this
   template" creates.

The third needs the full history, hence `fetch-depth: 0`. When none of the three fits, the run stops and asks for
`base`.

Switching from actions-template-sync is replacing its step with this one; keep `.templatesyncignore`. Close its open
pull request: the first run here proposes the same updates without reverting your changes.

## Your own names

A repository made from a template usually renames things: a package, a directory, a title. Give the pairs in a JSON
file as `replacements-file`, and the template's versions are rewritten before they are compared with yours:

```json
{
  "pairs": [["template_package", "my_package"], ["Template Title", "My Title"]],
  "verbatim": ["LICENSE", "CHANGELOG.md"]
}
```

The longest name is replaced first. Paths are renamed as well, so `template_package/x.py` in the template is merged
into your `my_package/x.py`. Files matched by `verbatim`, binary files and symlinks keep the template's text. Lines in
`.templatesyncignore` and `hold` may use either name.

## Inputs

`template` is required; the rest are optional.

| Input               | Default                         | Meaning                                                   |
| ------------------- | ------------------------------- | --------------------------------------------------------- |
| `template`          |                                 | `owner/name` on this server, or a clone URL               |
| `template-branch`   | `main`                          | Branch of the template                                    |
| `base`              | from the record                 | Template commit to compare with, for this run only        |
| `record-file`       | `.templatesync.json`            | Where the merged template commit is recorded              |
| `ignore-file`       | `.templatesyncignore`           | Paths left alone, one pathspec per line                   |
| `replacements-file` | none                            | [Your own names](#your-own-names)                         |
| `hold`              | none                            | Paths this run must not change, one pathspec per line     |
| `branch`            | `chore/template-sync`           | Branch the merge is pushed to                             |
| `title`             | `chore: merge template updates` | Title of the pull request and subject of its commit       |
| `labels`            | `template-sync`                 | Comma-separated labels for a new pull request             |
| `dry-run`           | `false`                         | List what would happen in the job summary, change nothing |
| `github-token`      | the workflow's token            | Pushes the branch and opens the pull request              |

Lines in `.templatesyncignore` and `hold` are git pathspecs, read as `git reset` reads them: `tests/` is the
top-level directory only, `*.py` matches in every directory, and `:(glob)**/LICENSE` uses glob magic. A `#` starts a
comment.

## Outputs

| Output                | Example                             | Meaning                                             |
| --------------------- | ----------------------------------- | --------------------------------------------------- |
| `changes`             | `[{"path":"a.md","kind":"update"}]` | Every path the merge changes or reports             |
| `conflicts`           | `2`                                 | Files with conflict markers                         |
| `needs-a-look`        | `3`                                 | Paths to look at before merging, conflicts included |
| `template-commit`     | `3db2509…`                          | The template commit merged                          |
| `base`                | `ff88741…`                          | The template commit both sides were compared with   |
| `base-source`         | `the record`                        | Where the base came from                            |
| `pull-request-state`  | `created`                           | `created`, `updated`, `kept` or `declined`          |
| `pull-request-number` | `12`                                | Number of the pull request, where there is one      |
| `pull-request-url`    | `https://github.com/…/pull/12`      | Its address                                         |

## Permissions

`contents: write` to push the branch and `pull-requests: write` to open the pull request. The token reaches git
through the environment, never the command line, and goes only to the server the workflow runs on.

## Gitea and Forgejo

The action is built for GitHub. On Gitea and Forgejo it merges and opens the pull request, but these servers have no
draft pull requests: one with conflicts opens ready for review, with a warning in the run. It has not been run on
their runners.

## Versions

| Reference                | Gets                           | Moves             |
| ------------------------ | ------------------------------ | ----------------- |
| `@<commit SHA> # vX.Y.Z` | exactly that code; recommended | never             |
| `@vX.Y.Z`                | that release                   | never             |
| `@vX.Y`                  | its patch releases             | with each patch   |
| `@vX`                    | every compatible release       | with each release |

A change to an input, an output or the record that breaks an existing workflow is a new major version. Renovate and
Dependabot both update a SHA pin that carries the version in a comment.

## License

[Apache-2.0](LICENSE)

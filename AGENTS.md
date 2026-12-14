# AI Agent Instructions

A JavaScript action without dependencies that merges a template repository's changes into a repository made from it,
three-way, file by file, against the template commit the repository last took over.

`mise install` brings the tools; `script/check` lints and runs the tests in `test/*.test.js`. `script/move-tags.js`
moves the version tags after a release.

- No dependencies: the repository is what runs, with `contents: write` and `pull-requests: write`, in other people's
  workflows.
- Send text to the log through `src/runner.js`, which keeps it from starting a workflow command.
- Never overwrite a change the repository made itself without a conflict that shows it. Anything that changes what
  happens to a file gets a test case.
- A renamed or removed input or output, a changed default, or a changed format of the recorded base is a breaking
  change.
- Pin actions to a commit SHA with the version in a comment.
- Commit subjects follow Conventional Commits. Work reaches `main` through a squash-merged pull request.
- Never push to `main`, never merge a pull request, never publish a release, never move a tag unless asked.

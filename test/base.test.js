import assert from "node:assert/strict";
import { test } from "node:test";
import { findBase, readRecord, SYNC_BRANCH, syncPullRequests } from "../src/base.js";
import { createGit } from "../src/git.js";
import { plan } from "../src/merge.js";
import { commit, git, repository } from "./repo.js";

/** A template with three commits and a project that fetched it, starting as a copy of its second commit. */
function setup(name) {
  const template = repository(`${name}-template`);
  const first = commit(template, { "a.md": "a\n" });
  const second = commit(template, { "a.md": "a, second\n", "b.md": "b\n" });
  const third = commit(template, { "a.md": "a, third\n", "b.md": "b\n" });
  const project = repository(`${name}-project`);
  commit(project, { "a.md": "a, second\n", "b.md": "b\n" }, "Initial commit");
  commit(project, { "b.md": "b, ours\n" });
  git(project, "fetch", "--quiet", template, "+refs/heads/main:refs/template");
  return { project, gitOf: createGit(project), first, second, third };
}

const options = (s, extra = {}) => ({ ours: "HEAD", theirs: s.third, input: "", record: null, ...extra });

test("the base input wins, then the record", async () => {
  const s = setup("order");
  const record = { commit: s.first, held: {} };
  const pullRequests = async () => [{ number: 7, prefix: s.second.slice(0, 7) }];
  assert.deepEqual(await findBase(s.gitOf, options(s, { input: s.second, record, pullRequests })), {
    commit: s.second,
    held: {},
    source: "the base input",
  });
  assert.equal((await findBase(s.gitOf, options(s, { record, pullRequests }))).source, "the record");
});

test("without a record, the last merged sync pull request whose commit the template has", async () => {
  const s = setup("pulls");
  const pullRequests = async () => [
    { number: 9, prefix: "abcdef0" },
    { number: 8, prefix: s.first.slice(0, 7) },
  ];
  assert.deepEqual(await findBase(s.gitOf, options(s, { pullRequests })), {
    commit: s.first,
    held: {},
    source: "pull request #8",
  });
});

test("then the template commit whose tree the first commit has", async () => {
  const s = setup("roots");
  const found = await findBase(s.gitOf, options(s, { pullRequests: async () => [] }));
  assert.equal(found.commit, s.second);
  assert.match(found.source, /^the first commit [0-9a-f]{12}$/);
});

test("no base, or one outside the template, stops the run", async () => {
  const s = setup("none");
  commit(s.project, { "a.md": "unrelated\n" });
  git(s.project, "checkout", "--quiet", "--orphan", "fresh");
  commit(s.project, { "a.md": "unrelated\n" });
  await assert.rejects(findBase(s.gitOf, options(s)), /no base found/);
  await assert.rejects(findBase(s.gitOf, options(s, { input: "0".repeat(40) })), /not a commit of the template/);
  const held = { "b.md": "1".repeat(40) };
  await assert.rejects(
    findBase(s.gitOf, options(s, { record: { commit: s.first, held } })),
    /held base for b\.md 1{40} is not a commit/,
  );
});

test("a shallow clone cannot tell its first commit", async () => {
  const s = setup("shallow");
  const shallow = { ...s.gitOf, isShallow: () => true };
  await assert.rejects(findBase(shallow, options(s)), /fetch-depth: 0/);
});

test("the record is read from the commit and checked", () => {
  const s = setup("record");
  const g = s.gitOf;
  assert.equal(readRecord(g, "HEAD", ".templatesync.json"), null);
  commit(s.project, { ".templatesync.json": JSON.stringify({ commit: s.first, held: { "b.md": s.second } }) });
  assert.deepEqual(readRecord(g, "HEAD", ".templatesync.json"), { commit: s.first, held: { "b.md": s.second } });
  commit(s.project, { ".templatesync.json": JSON.stringify({ commit: s.first }) });
  assert.deepEqual(readRecord(g, "HEAD", ".templatesync.json").held, {});
  for (const [content, message] of [
    ["{", /\.templatesync\.json: /],
    [JSON.stringify({ commit: "abc" }), /full commit id/],
    [JSON.stringify({ commit: s.first, held: ["b.md"] }), /held must map/],
    [JSON.stringify({ commit: s.first, held: { "b.md": "abc" } }), /held must map/],
  ]) {
    commit(s.project, { ".templatesync.json": content });
    assert.throws(() => readRecord(g, "HEAD", ".templatesync.json"), message);
  }
});

test("only merged sync pull requests of this repository count, the last merged first", async () => {
  const pull = (number, ref, merged_at, repo = "me/project") => ({
    number,
    merged_at,
    head: { ref, repo: { full_name: repo } },
  });
  const client = {
    pages: async (url) => {
      assert.equal(url, "https://api.example.org/repos/me/project/pulls?state=closed&per_page=100");
      return [
        pull(1, "chore/template_sync_aaaaaaa", "2026-01-01T00:00:00Z"),
        pull(2, "chore/template_sync_bbbbbbb", "2026-03-01T00:00:00Z"),
        pull(3, "chore/template_sync_ccccccc", null),
        pull(4, "chore/template_sync_ddddddd", "2026-04-01T00:00:00Z", "someone/fork"),
        pull(5, "renovate/node-24", "2026-05-01T00:00:00Z"),
        { number: 6, merged_at: "2026-06-01T00:00:00Z", head: { ref: "chore/template_sync_eeeeeee", repo: null } },
      ];
    },
  };
  assert.deepEqual(await syncPullRequests(client, "https://api.example.org", "me/project"), [
    { number: 2, prefix: "bbbbbbb" },
    { number: 1, prefix: "aaaaaaa" },
  ]);
  assert.match("template_sync_0123abc", SYNC_BRANCH);
  assert.doesNotMatch("chore/template_sync_xyz", SYNC_BRANCH);
});

test("a held path is merged against its older base", () => {
  const s = setup("held");
  commit(s.project, { "a.md": "a, ours\n" });
  const kinds = (held) =>
    plan(s.gitOf, { ours: "HEAD", base: s.third, theirs: s.third, held }).map(({ path, kind, base }) => [
      path,
      kind,
      base,
    ]);
  assert.deepEqual(kinds({}), [
    ["a.md", "keep", s.third],
    ["b.md", "keep", s.third],
  ]);
  // b.md is absent in the first commit, so against that base both sides added it, differently.
  assert.deepEqual(kinds({ "b.md": s.first }), [
    ["a.md", "keep", s.third],
    ["b.md", "conflict", s.first],
  ]);
});

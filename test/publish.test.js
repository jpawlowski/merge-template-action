import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { nextRecord } from "../src/base.js";
import { run } from "../src/main.js";
import { mergedTemplate, TRAILER } from "../src/publish.js";
import { commit, git, readOutputs, repository } from "./repo.js";

const API = "https://api.example.org";

const SYNC_HEAD = { ref: "chore/template-sync", repo: { full_name: "me/project" } };
const OPEN = { number: 5, draft: false, node_id: "PR_5", html_url: "https://example.org/pull/5", head: SYNC_HEAD };

/**
 * A fake API that, like some forges, ignores the head filter: open and closed are every pull request it lists.
 * calls is what was asked of it.
 */
function fakeApi({
  open = [],
  closed = [],
  comments = [],
  graphql = {},
  refuseDraft = false,
  dropDraft = false,
  refuseLabels = false,
} = {}) {
  const calls = [];
  const openPulls = [open].flat();
  const client = {
    get: async (url) => {
      calls.push(["GET", url]);
      throw new Error(`unexpected GET ${url}`);
    },
    pages: async (url) => {
      calls.push(["GET", url]);
      if (url.includes("/comments")) return comments;
      if (url.includes("state=open")) return openPulls;
      if (url.includes("state=closed")) return closed;
      return [];
    },
    post: async (url, body) => {
      calls.push(["POST", url, body]);
      if (url.endsWith("/pulls")) {
        if (refuseDraft && body.draft) throw Object.assign(new Error("422 drafts unavailable"), { status: 422 });
        const pull = { number: 5, html_url: "https://example.org/pull/5", node_id: "PR_5", ...body };
        return dropDraft ? { ...pull, draft: false } : pull;
      }
      if (url.endsWith("/graphql")) return graphql;
      if (refuseLabels && url.endsWith("/labels")) throw new Error("403 labels refused");
      return {};
    },
    patch: async (url, body) => {
      calls.push(["PATCH", url, body]);
      return { ...openPulls.find((pull) => url.endsWith(`/${pull.number}`)), ...body };
    },
  };
  return { calls, make: () => client };
}

/** A template, and a project made from its first commit with a bare remote as its server. */
function setup(name, projectFiles = {}) {
  const template = repository(`${name}-template`);
  const first = commit(template, { "a.md": "a\n", "b.md": "one\ntwo\nthree\n", ".github/workflows/ci.yml": "ci\n" });
  const theirs = commit(template, {
    "a.md": "a, new\n",
    "b.md": "one\ntwo\nTHREE\n",
    ".github/workflows/ci.yml": "ci, new\n",
  });
  const project = repository(`${name}-project`);
  commit(project, { "a.md": "a\n", "b.md": "one\ntwo\nthree\n", ".github/workflows/ci.yml": "ci\n" });
  if (Object.keys(projectFiles).length) commit(project, projectFiles);
  const server = join(dirname(project), `${name}-server`);
  const remote = join(server, "me", "project.git");
  mkdirSync(remote, { recursive: true });
  git(remote, "init", "--quiet", "--bare");
  git(project, "push", "--quiet", remote, "main");
  return { template, project, remote, server, first, theirs };
}

async function action(s, api, inputs = {}) {
  const outputFile = join(s.server, `${Date.now()}-output`);
  writeFileSync(outputFile, "");
  const env = {
    GITHUB_OUTPUT: outputFile,
    GITHUB_REPOSITORY: "me/project",
    GITHUB_SERVER_URL: s.server,
    GITHUB_API_URL: API,
    GITHUB_REF: "refs/heads/main",
    "INPUT_GITHUB-TOKEN": "t",
    INPUT_TEMPLATE: s.template,
    INPUT_BASE: s.first,
  };
  for (const [name, value] of Object.entries(inputs)) env[`INPUT_${name.toUpperCase()}`] = value;
  const lines = [];
  const status = await run(env, { cwd: s.project, write: (line) => lines.push(line), client: api.make });
  const outputs = readOutputs(outputFile);
  return { status, outputs, log: lines.join("\n") };
}

const branchHead = (s) => git(s.remote, "for-each-ref", "--format=%(objectname)", "refs/heads/chore/template-sync");
const show = (s, path) => git(s.remote, "show", `chore/template-sync:${path}`);

test("a run pushes the merge with its record and opens a pull request", async () => {
  const s = setup("create");
  const api = fakeApi();
  const { status, outputs, log } = await action(s, api);
  assert.equal(status, 0, log);
  assert.equal(outputs["pull-request-state"], "created");
  assert.equal(outputs["pull-request-number"], "5");

  assert.equal(show(s, "a.md"), "a, new");
  assert.deepEqual(JSON.parse(show(s, ".templatesync.json")), { commit: s.theirs });
  const head = branchHead(s);
  assert.equal(git(s.remote, "rev-parse", `${head}^`), git(s.project, "rev-parse", "HEAD"));
  assert.equal(mergedTemplate(git(s.remote, "log", "-1", "--format=%B", head)), s.theirs);
  assert.equal(git(s.project, "status", "--porcelain"), "", "the working tree stays as it is");

  const created = api.calls.find(([method, url]) => method === "POST" && url.endsWith("/repos/me/project/pulls"));
  assert.equal(created[2].head, "chore/template-sync");
  assert.equal(created[2].base, "main");
  assert.equal(created[2].draft, false);
  assert.match(created[2].body, new RegExp(`template-commit=${s.theirs}`));
  assert.ok(api.calls.some(([, url, body]) => url.endsWith("/issues/5/labels") && body.labels[0] === "template-sync"));
});

test("a second run with nothing new keeps the branch and updates the pull request", async () => {
  const s = setup("again");
  await action(s, fakeApi());
  const before = branchHead(s);
  const api = fakeApi({ open: OPEN });
  const { status, outputs, log } = await action(s, api);
  assert.equal(status, 0, log);
  assert.equal(outputs["pull-request-state"], "updated");
  assert.equal(branchHead(s), before, "an unchanged merge is not pushed again");
  assert.ok(api.calls.some(([method, url]) => method === "PATCH" && url.endsWith("/pulls/5")));
});

test("a branch with someone's own commit stays, and the pull request hears of the newer commit once", async () => {
  const s = setup("kept");
  await action(s, fakeApi());
  const clone = repository("kept-clone");
  git(clone, "fetch", "--quiet", s.remote, "chore/template-sync");
  git(clone, "checkout", "--quiet", "FETCH_HEAD");
  const fix = commit(clone, { "b.md": "fixed by hand\n" });
  git(clone, "push", "--quiet", s.remote, `${fix}:refs/heads/chore/template-sync`);

  const open = OPEN;
  const api = fakeApi({ open });
  const { outputs } = await action(s, api);
  assert.equal(outputs["pull-request-state"], "kept");
  assert.equal(branchHead(s), fix);
  const comment = api.calls.find(([method, url]) => method === "POST" && url.endsWith("/issues/5/comments"));
  assert.match(comment[2].body, /newer commit/);

  const again = fakeApi({ open, comments: [{ body: comment[2].body }] });
  await action(s, again);
  assert.ok(!again.calls.some(([method, url]) => method === "POST" && url.endsWith("/comments")));
});

test("a template commit a closed pull request offered is not offered again", async () => {
  const s = setup("declined");
  const closed = [
    { merged_at: null, head: SYNC_HEAD, body: `x <!-- merge-template-action template-commit=${s.theirs} -->` },
  ];
  const api = fakeApi({ closed });
  const { outputs } = await action(s, api);
  assert.equal(outputs["pull-request-state"], "declined");
  assert.equal(branchHead(s), "", "nothing is pushed");
});

test("a conflict opens a draft, and an open pull request becomes one", async () => {
  const s = setup("conflict", { "b.md": "one\ntwo\nthree, ours\n" });
  const api = fakeApi();
  const { outputs } = await action(s, api);
  assert.equal(outputs.conflicts, "1");
  assert.equal(api.calls.find(([, url]) => url.endsWith("/pulls"))[2].draft, true);
  assert.match(show(s, "b.md"), /^<<<<<<< this repository/m);

  const update = fakeApi({ open: OPEN });
  await action(s, update);
  const converted = update.calls.find(([, url]) => url === `${API}/graphql`);
  assert.deepEqual(converted[2].variables, { id: "PR_5" });
});

test("held paths are not changed, and the record keeps their base", async () => {
  const s = setup("hold");
  const { outputs, log } = await action(s, fakeApi(), { hold: ".github/workflows/" });
  assert.equal(outputs["pull-request-state"], "created", log);
  assert.equal(show(s, ".github/workflows/ci.yml"), "ci");
  assert.deepEqual(JSON.parse(show(s, ".templatesync.json")), {
    commit: s.theirs,
    held: { ".github/workflows/": s.first },
  });
  assert.match(log, /Held back[^\n]*\n\n- `\.github\/workflows\/ci\.yml`/);
});

test("the record drops what is no longer held and keeps an older held base", () => {
  assert.deepEqual(nextRecord("c", [], { base: "b", held: { x: "a" } }), { commit: "c" });
  assert.deepEqual(nextRecord("c", ["x", "y"], { base: "b", held: { x: "a" } }), {
    commit: "c",
    held: { x: "a", y: "b" },
  });
  assert.equal(mergedTemplate(`subject\n\n${TRAILER}: ${"a".repeat(40)}\n`), "a".repeat(40));
  assert.equal(mergedTemplate("subject\n"), null);
});

test("nothing to change opens nothing", async () => {
  const s = setup("nothing");
  const api = fakeApi();
  const { status, log } = await action(s, api, { base: s.theirs });
  assert.equal(status, 0, log);
  assert.match(log, /No file changes to propose/);
  assert.equal(api.calls.length, 0);
});

test("an amended commit of the action is someone's own, and the branch stays", async () => {
  const s = setup("amended");
  await action(s, fakeApi());
  const clone = repository("amended-clone");
  git(clone, "fetch", "--quiet", s.remote, "chore/template-sync");
  git(clone, "checkout", "--quiet", "FETCH_HEAD");
  git(clone, "commit", "--quiet", "--amend", "--no-edit", "--allow-empty");
  const amended = git(clone, "rev-parse", "HEAD");
  assert.match(git(clone, "log", "-1", "--format=%B"), new RegExp(`${TRAILER}: ${s.theirs}`));
  git(clone, "push", "--quiet", "--force", s.remote, "HEAD:refs/heads/chore/template-sync");

  commit(s.template, { "a.md": "a, newer\n" });
  const { outputs } = await action(s, fakeApi({ open: OPEN }));
  assert.equal(outputs["pull-request-state"], "kept");
  assert.equal(branchHead(s), amended);
});

test("another branch's open pull request is left alone, even where the forge ignores the head filter", async () => {
  const s = setup("other");
  const other = { ...OPEN, number: 9, head: { ref: "feature", repo: { full_name: "me/project" } } };
  const fork = { ...OPEN, number: 8, head: { ref: "chore/template-sync", repo: { full_name: "someone/fork" } } };
  const api = fakeApi({ open: [other, fork] });
  const { outputs } = await action(s, api);
  assert.equal(outputs["pull-request-state"], "created");
  assert.ok(!api.calls.some(([method]) => method === "PATCH"));
});

test("a refused draft conversion is a warning", async () => {
  const s = setup("refused", { "b.md": "one\ntwo\nthree, ours\n" });
  const api = fakeApi({ open: OPEN, graphql: { errors: [{ message: "not allowed" }] } });
  const { status, log } = await action(s, api);
  assert.equal(status, 0, log);
  assert.match(log, /::warning [^\n]*#5 has conflicts but stays ready: not allowed/);
});

test("where drafts are refused or dropped, a ready pull request opens with a warning", async () => {
  for (const option of ["refuseDraft", "dropDraft"]) {
    const s = setup(`nodraft-${option}`, { "b.md": "one\ntwo\nthree, ours\n" });
    const api = fakeApi({ [option]: true });
    const { status, outputs, log } = await action(s, api);
    assert.equal(status, 0, log);
    assert.equal(outputs["pull-request-state"], "created");
    assert.match(log, /::warning [^\n]*#5 has conflicts but is ready for review/);
  }
});

test("a draft whose labels fail warns about the labels only", async () => {
  const s = setup("nolabels", { "b.md": "one\ntwo\nthree, ours\n" });
  const { status, log } = await action(s, fakeApi({ refuseLabels: true }));
  assert.equal(status, 0, log);
  assert.match(log, /::warning [^\n]*labels not set: 403 labels refused/);
  assert.doesNotMatch(log, /ready for review/);
});

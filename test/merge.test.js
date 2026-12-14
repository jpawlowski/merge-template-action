import assert from "node:assert/strict";
import { test } from "node:test";
import { createGit } from "../src/git.js";
import {
  ADD,
  CONFLICT,
  createRenderer,
  DELETE,
  decide,
  KEEP,
  KEEP_DELETED_UPSTREAM,
  MERGE,
  pathspecs,
  plan,
  STAY_DELETED,
  STAY_DELETED_CHANGED,
  UPDATE,
} from "../src/merge.js";
import { commit, git, repository } from "./repo.js";

const file = (text, mode = "100644") => ({ mode, data: Buffer.from(text) });
const merge = { mergeFile: createGit(process.cwd()).mergeFile, labels: ["ours", "base", "theirs"] };
const kindOf = (base, ours, theirs) => decide(base, ours, theirs, merge)?.kind ?? null;

const A = file("a\n");
const B = file("b\n");
const C = file("c\n");

test("a change only one side made wins", () => {
  assert.equal(kindOf(A, A, B), UPDATE);
  assert.equal(decide(A, A, B, merge).result, B);
  assert.equal(kindOf(A, B, A), KEEP);
  assert.equal(decide(A, B, A, merge).result.data.toString(), "b\n");
});

test("nothing to do where both sides agree", () => {
  assert.equal(kindOf(A, A, A), null);
  assert.equal(kindOf(A, B, B), null);
  assert.equal(kindOf(A, null, null), null);
  assert.equal(kindOf(null, B, null), null);
});

test("a file only the template added arrives", () => {
  assert.equal(kindOf(null, null, A), ADD);
});

test("a deletion is carried over unless the other side changed the file", () => {
  assert.equal(kindOf(A, A, null), DELETE);
  assert.equal(decide(A, A, null, merge).result, null);
  assert.equal(kindOf(A, B, null), KEEP_DELETED_UPSTREAM);
  assert.equal(kindOf(A, null, A), STAY_DELETED);
  assert.equal(kindOf(A, null, B), STAY_DELETED_CHANGED);
});

test("changes to different lines merge, to the same line conflict", () => {
  const base = file("one\ntwo\nthree\nfour\nfive\n");
  const ours = file("one\nTWO\nthree\nfour\nfive\n");
  const theirs = file("one\ntwo\nthree\nfour\nFIVE\n");
  const merged = decide(base, ours, theirs, merge);
  assert.equal(merged.kind, MERGE);
  assert.equal(merged.result.data.toString(), "one\nTWO\nthree\nfour\nFIVE\n");

  const conflict = decide(A, B, C, merge);
  assert.equal(conflict.kind, CONFLICT);
  assert.equal(conflict.result.data.toString(), "<<<<<<< ours\nb\n||||||| base\na\n=======\nc\n>>>>>>> theirs\n");
});

test("a file both sides added differently is a conflict", () => {
  assert.equal(kindOf(null, B, C), CONFLICT);
});

test("a binary file both sides changed keeps this repository's version as a conflict", () => {
  const binary = (byte) => ({ mode: "100644", data: Buffer.from([0, byte]) });
  const decision = decide(binary(1), binary(2), binary(3), merge);
  assert.equal(decision.kind, CONFLICT);
  assert.deepEqual([...decision.result.data], [0, 2]);
});

test("a mode change is a change like any other", () => {
  assert.equal(kindOf(A, A, file("a\n", "100755")), UPDATE);
  assert.equal(kindOf(A, file("a\n", "100755"), A), KEEP);
  const base = file("one\ntwo\nthree\n");
  const merged = decide(base, file("ONE\ntwo\nthree\n"), file("one\ntwo\nTHREE\n", "100755"), merge);
  assert.equal(merged.result.mode, "100755");
});

test("pathspecs drop comments and blank lines the way actions-template-sync does", () => {
  const text = "# heading\r\ncustom_components/\n\n  tests/  # own tests\n.github/workflows/*.yml\n";
  assert.deepEqual(pathspecs(text), ["custom_components/", "tests/", ".github/workflows/*.yml"]);
});

test("the renderer replaces longer names first and leaves verbatim paths alone", () => {
  const render = createRenderer(
    [
      ["blue", "red"],
      ["blue_domain", "my_device"],
    ],
    new Set(["LICENSE"]),
  );
  assert.equal(render("a.md", file("blue_domain and blue\n")).data.toString(), "my_device and red\n");
  assert.equal(render("LICENSE", file("blue\n")).data.toString(), "blue\n");
  const binary = { mode: "100644", data: Buffer.from([0, 98]) };
  assert.equal(render("logo.png", binary), binary);
  assert.equal(render("gone.md", null), null);
});

test("a path named after the template is merged under the name this repository gave it", () => {
  const template = repository("renamed-template");
  const base = commit(template, { "blue_domain/x.py": "x\n", "LICENSE.blue_domain": "l\n" });
  const theirs = commit(template, { "blue_domain/x.py": "x, new\n", "LICENSE.blue_domain": "l, new\n" });
  const dir = repository("renamed-project");
  commit(dir, { "my_device/x.py": "x\n", "LICENSE.blue_domain": "l\n" });
  git(dir, "fetch", "--quiet", template, "+refs/heads/main:refs/template");
  const changes = plan(createGit(dir), {
    ours: "HEAD",
    base,
    theirs,
    replacements: { pairs: [["blue_domain", "my_device"]], verbatim: ["LICENSE.*"] },
  });
  assert.deepEqual(
    changes.map(({ path, kind }) => [path, kind]),
    [
      ["LICENSE.blue_domain", "update"],
      ["my_device/x.py", "update"],
    ],
  );

  const newer = commit(template, { "blue_domain/new.py": "new\n" });
  git(dir, "fetch", "--quiet", template, "+refs/heads/main:refs/template");
  const replacements = { pairs: [["blue_domain", "my_device"]] };
  for (const spec of ["my_device/", "blue_domain/"]) {
    const ignored = plan(createGit(dir), { ours: "HEAD", base, theirs: newer, ignore: [spec], replacements });
    assert.deepEqual(
      ignored.map(({ path }) => path),
      ["LICENSE.my_device"],
      `${spec} keeps the template's new file out`,
    );
    const held = plan(createGit(dir), { ours: "HEAD", base, theirs: newer, hold: [spec], replacements });
    assert.ok(
      held.filter(({ path }) => path.startsWith("my_device/")).every((change) => change.held),
      spec,
    );
  }
});

test("pathspecs match the way git reset matches them, wildcards and magic included", () => {
  const dir = repository("spec");
  const paths = ["tests/a.py", "script/tests/b.py", ".github/workflows/ci.yml", "docs/x/LICENSE", "README.md"];
  commit(dir, Object.fromEntries(paths.map((path) => [path, path])));
  const matching = (...specs) => createGit(dir).matching("HEAD", specs).sort();
  assert.deepEqual(matching("tests/"), ["tests/a.py"]);
  assert.deepEqual(matching(".github/workflows/*.yml"), [".github/workflows/ci.yml"]);
  assert.deepEqual(matching(":(glob)**/LICENSE"), ["docs/x/LICENSE"]);
  assert.deepEqual(matching("*.py"), ["script/tests/b.py", "tests/a.py"]);
  assert.deepEqual(matching(), []);
});

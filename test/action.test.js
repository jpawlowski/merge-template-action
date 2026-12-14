import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { run, templateUrl } from "../src/main.js";

const root = mkdtempSync(join(tmpdir(), "merge-template-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function repository(name) {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, "init", "--quiet", "--initial-branch=main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "core.autocrlf", "false");
  return dir;
}

function commit(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    const file = join(dir, path);
    if (content === null) {
      git(dir, "rm", "--quiet", path);
      continue;
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    git(dir, "add", path);
  }
  git(dir, "commit", "--quiet", "-m", "change");
  return git(dir, "rev-parse", "HEAD");
}

async function action(cwd, inputs) {
  const outputFile = join(cwd, "..", `${Date.now()}-output`);
  writeFileSync(outputFile, "");
  const env = { GITHUB_OUTPUT: outputFile };
  for (const [name, value] of Object.entries(inputs)) env[`INPUT_${name.toUpperCase()}`] = value;
  const lines = [];
  const status = await run(env, { cwd, write: (line) => lines.push(line) });
  const outputs = {};
  for (const [, name, , value] of readFileSync(outputFile, "utf8").matchAll(/^(\S+)<<(EOF-\S+)\n([\s\S]*?)\n\2$/gm)) {
    outputs[name] = value;
  }
  return { status, outputs, log: lines.join("\n") };
}

test("a dry run reports every decision against a real template", async () => {
  const template = repository("template");
  const base = commit(template, {
    "README.md": "# Blue Title\n",
    "script/check": "check blue_domain\n",
    "docs/guide.md": "one\ntwo\nthree\nfour\nfive\n",
    "old.md": "old\n",
    "removed-here.md": "gone\n",
    "tests/test_blue.py": "blue_domain\n",
    LICENSE: "blue_domain stays\n",
  });

  const project = repository("project");
  commit(project, {
    "README.md": "# My Device\n",
    "script/check": "check my_device\n",
    "docs/guide.md": "one\nTWO\nthree\nfour\nfive\n",
    "old.md": "old\n",
    "tests/test_mine.py": "my_device\n",
    LICENSE: "blue_domain stays\n",
    ".templatesyncignore": "# ours\ntests/\n",
    "names.json": JSON.stringify({ pairs: [["blue_domain", "my_device"]], verbatim: ["LICENSE"] }),
  });

  commit(template, {
    "script/check": "check blue_domain --all\n",
    "docs/guide.md": "one\ntwo\nthree\nfour\nFIVE\n",
    "old.md": null,
    "removed-here.md": "gone, changed\n",
    "new.md": "new for blue_domain\n",
    "tests/test_blue.py": "blue_domain changed\n",
    LICENSE: "blue_domain stays, changed\n",
  });

  const { status, outputs, log } = await action(project, {
    template,
    base,
    "replacements-file": "names.json",
  });
  assert.equal(status, 0, log);
  const kinds = Object.fromEntries(JSON.parse(outputs.changes).map(({ path, kind }) => [path, kind]));
  assert.deepEqual(kinds, {
    LICENSE: "update",
    "README.md": "keep",
    "docs/guide.md": "merge",
    "new.md": "add",
    "old.md": "delete",
    "removed-here.md": "stay deleted, changed in the template",
    "script/check": "update",
  });
  assert.equal(outputs.conflicts, "0");
  assert.equal(outputs["needs-a-look"], "1");
  assert.equal(outputs["template-commit"], git(template, "rev-parse", "HEAD"));
  assert.equal(git(project, "status", "--porcelain"), "", "a dry run changes nothing");
});

test("only dry runs for now, and a base the template lacks stops the run", async () => {
  const template = repository("template-2");
  commit(template, { "a.md": "a\n" });
  const project = repository("project-2");
  commit(project, { "a.md": "a, ours\n" });

  const wet = await action(project, { template, base: "HEAD", "dry-run": "false" });
  assert.equal(wet.status, 1);
  assert.match(wet.log, /only does dry runs/);

  for (const base of ["0".repeat(40), "HEAD"]) {
    const missing = await action(project, { template, base });
    assert.equal(missing.status, 1);
    assert.match(missing.log, /is not a commit of the template/);
  }
});

test("owner/name becomes a clone URL on the workflow's server", () => {
  assert.equal(templateUrl("owner/repo"), "https://github.com/owner/repo.git");
  assert.equal(templateUrl("owner/repo", "https://git.example.org/"), "https://git.example.org/owner/repo.git");
  assert.equal(templateUrl("/tmp/template"), "/tmp/template");
  assert.equal(templateUrl("../template"), "../template");
});

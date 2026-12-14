// Throwaway git repositories for the tests.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after } from "node:test";

const root = mkdtempSync(join(tmpdir(), "merge-template-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

export const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

export function repository(name) {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, "init", "--quiet", "--initial-branch=main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "core.autocrlf", "false");
  return dir;
}

/** Commit files, a null content deleting one, and return the commit id. */
export function commit(dir, files, message = "change") {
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
  git(dir, "commit", "--quiet", "--allow-empty", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

/** The outputs a run wrote to its GITHUB_OUTPUT file. */
export function readOutputs(file) {
  const outputs = {};
  for (const [, name, , value] of readFileSync(file, "utf8").matchAll(/^(\S+)<<(EOF-\S+)\n([\s\S]*?)\n\2$/gm)) {
    outputs[name] = value;
  }
  return outputs;
}

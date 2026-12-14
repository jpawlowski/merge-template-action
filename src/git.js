// The git commands the merge needs, run as child processes. git never asks for credentials here: a run has no one
// to answer.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const SYMLINK = "120000";
export const GITLINK = "160000";

export function createGit(cwd) {
  function run(args, { allow = [0], input, env = {} } = {}) {
    const result = spawnSync("git", args, {
      cwd,
      input,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
      maxBuffer: 1024 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    if (!allow.includes(result.status)) {
      throw new Error(`git ${args[0]} failed: ${result.stderr.toString().trim()}`);
    }
    return result;
  }
  const text = (args, options) => run(args, options).stdout.toString();
  const zeroSeparated = (output) => output.split("\0").filter(Boolean);
  const withTempDir = (fn) => {
    const folder = mkdtempSync(join(tmpdir(), "merge-template-"));
    try {
      return fn(folder);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  };

  return {
    /** Fetch one branch of url into ref, with its whole history, and return the commit it points at. */
    fetch(url, branch, ref, env) {
      run(["fetch", "--quiet", "--no-tags", url, `+refs/heads/${branch}:${ref}`], { env });
      return this.commit(ref);
    },

    /** The full commit id of rev, or null where it names no commit. */
    commit(rev) {
      const result = run(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { allow: [0, 1] });
      return result.status === 0 ? result.stdout.toString().trim() : null;
    },

    /** The files of a commit: path → { mode, oid }. Submodules count as files with the gitlink mode. */
    tree(rev) {
      const files = new Map();
      for (const line of zeroSeparated(text(["ls-tree", "-r", "-z", "--full-tree", rev]))) {
        const tab = line.indexOf("\t");
        const [mode, type, oid] = line.slice(0, tab).split(" ");
        if (type === "blob" || type === "commit") files.set(line.slice(tab + 1), { mode, oid });
      }
      return files;
    },

    /** Every commit of rev's history with its tree, newest first: [{ commit, tree }]. */
    history(rev) {
      return text(["log", "--format=%H %T", rev])
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [commit, tree] = line.split(" ");
          return { commit, tree };
        });
    },

    /** The commits of rev's history that have no parent. */
    roots(rev) {
      return text(["rev-list", "--max-parents=0", rev]).split("\n").filter(Boolean);
    },

    /** The tree id of a commit. */
    treeOf(rev) {
      return text(["rev-parse", `${rev}^{tree}`]).trim();
    },

    /** Whether this clone was made with a limited depth, so that its oldest commits are not its real roots. */
    isShallow() {
      return text(["rev-parse", "--is-shallow-repository"]).trim() === "true";
    },

    /** The content of path in rev, or null where rev has no such file. */
    show(rev, path) {
      const result = run(["cat-file", "blob", `${rev}:${path}`], { allow: [0, 128] });
      return result.status === 0 ? result.stdout : null;
    },

    /** Store data as a blob and return its id. */
    hashObject(data) {
      return run(["hash-object", "-w", "--stdin"], { input: data }).stdout.toString().trim();
    },

    /**
     * The tree of parent with entries applied, built in a throwaway index so the working tree stays as it is.
     * entries is [{ path, mode, oid }], with oid null to remove the path.
     */
    buildTree(parent, entries) {
      return withTempDir((folder) => {
        const env = { GIT_INDEX_FILE: join(folder, "index") };
        run(["read-tree", parent], { env });
        const lines = entries.map(({ path, mode, oid }) =>
          oid ? `${mode} ${oid}\t${path}\0` : `0 ${"0".repeat(40)}\t${path}\0`,
        );
        run(["update-index", "-z", "--index-info"], { env, input: lines.join("") });
        return text(["write-tree"], { env }).trim();
      });
    },

    /** A commit of tree on parent, by identity { name, email }; returns its id. */
    commitTree(tree, parent, message, { name, email }) {
      const env = {
        GIT_AUTHOR_NAME: name,
        GIT_AUTHOR_EMAIL: email,
        GIT_COMMITTER_NAME: name,
        GIT_COMMITTER_EMAIL: email,
      };
      return text(["commit-tree", tree, "-p", parent, "-F", "-"], { env, input: message }).trim();
    },

    /** The name of the checked-out branch, or null where HEAD is detached. */
    currentBranch() {
      const result = run(["symbolic-ref", "--quiet", "--short", "HEAD"], { allow: [0, 1] });
      return result.status === 0 ? result.stdout.toString().trim() : null;
    },

    /** The commit message of rev. */
    message(rev) {
      return text(["log", "-1", "--format=%B", rev]);
    },

    /** The author's and the committer's email of rev. */
    emails(rev) {
      const [author, committer] = text(["log", "-1", "--format=%ae%n%ce", rev]).split("\n");
      return { author, committer };
    },

    /** The first parent of rev, or null for a root commit. */
    parent(rev) {
      return this.commit(`${rev}^`);
    },

    /** The commit a branch of url points at, or null where it has none. env carries the credentials. */
    remoteBranch(url, branch, env) {
      const line = text(["ls-remote", "--heads", url, `refs/heads/${branch}`], { env }).split("\n")[0];
      return line ? line.split("\t")[0] : null;
    },

    /** Point branch of url at commit, provided it still points at expected (null: does not exist yet). */
    push(url, commit, branch, expected, env) {
      run(
        [
          "push",
          "--quiet",
          `--force-with-lease=refs/heads/${branch}:${expected ?? ""}`,
          url,
          `${commit}:refs/heads/${branch}`,
        ],
        {
          env,
        },
      );
    },

    /** The contents of many blobs, read by one git process: oid → Buffer. */
    blobs(oids) {
      const unique = [...new Set(oids)];
      const contents = new Map();
      if (unique.length === 0) return contents;
      const out = run(["cat-file", "--batch"], { input: unique.map((oid) => `${oid}\n`).join("") }).stdout;
      for (let at = 0; at < out.length; ) {
        const end = out.indexOf(10, at);
        const [oid, type, size] = out.subarray(at, end).toString().split(" ");
        if (type !== "blob") throw new Error(`git cat-file: ${oid} is ${type ?? "missing"}`);
        contents.set(oid, out.subarray(end + 1, end + 1 + Number(size)));
        at = end + 1 + Number(size) + 1;
      }
      return contents;
    },

    /**
     * The paths of rev that one of the pathspecs matches, as git reset matches them: wildcards cross directories and
     * pathspec magic works. git ls-tree knows neither, so rev is read into a throwaway index and listed from there.
     */
    matching(rev, pathspecs) {
      if (pathspecs.length === 0) return [];
      return withTempDir((folder) => {
        const env = { GIT_INDEX_FILE: join(folder, "index") };
        run(["read-tree", rev], { env });
        return zeroSeparated(text(["ls-files", "-z", "--cached", "--full-name", "--", ...pathspecs], { env }));
      });
    },

    /** As matching, for files under other names than a commit has them: a Map of path → { mode, oid }. */
    matchingFiles(files, pathspecs) {
      if (pathspecs.length === 0 || files.size === 0) return [];
      return withTempDir((folder) => {
        const env = { GIT_INDEX_FILE: join(folder, "index") };
        const lines = [...files].map(([path, { mode, oid }]) => `${mode} ${oid}\t${path}\0`);
        run(["update-index", "-z", "--add", "--index-info"], { env, input: lines.join("") });
        return zeroSeparated(text(["ls-files", "-z", "--cached", "--full-name", "--", ...pathspecs], { env }));
      });
    },

    /** Merge three texts; returns the result and whether it holds conflict markers. */
    mergeFile(ours, base, theirs, labels) {
      return withTempDir((folder) => {
        const files = [ours, base, theirs].map((content, i) => {
          const file = join(folder, String(i));
          writeFileSync(file, content);
          return file;
        });
        // The exit code is the number of conflicts, up to 127; above that git failed.
        const result = run(["merge-file", "-p", "--diff3", ...labels.flatMap((l) => ["-L", l]), ...files], {
          allow: Array.from({ length: 128 }, (_, i) => i),
        });
        return { data: result.stdout, conflicted: result.status > 0 };
      });
    },
  };
}

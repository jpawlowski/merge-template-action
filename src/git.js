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

  return {
    /** Fetch one branch of url into ref, with its whole history, and return the commit it points at. */
    fetch(url, branch, ref) {
      run(["fetch", "--quiet", "--no-tags", url, `+refs/heads/${branch}:${ref}`]);
      return this.commit(ref);
    },

    /** The full commit id of rev, or null where it names no commit. */
    commit(rev) {
      const result = run(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { allow: [0, 1] });
      return result.status === 0 ? result.stdout.toString().trim() : null;
    },

    /** Whether ancestor is in the history of rev, rev itself included. */
    isAncestor(ancestor, rev) {
      return run(["merge-base", "--is-ancestor", ancestor, rev], { allow: [0, 1] }).status === 0;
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

    /** The content of a blob. */
    blob(oid) {
      return run(["cat-file", "blob", oid]).stdout;
    },

    /**
     * The paths of rev that one of the pathspecs matches, as git reset matches them: wildcards cross directories and
     * pathspec magic works. git ls-tree knows neither, so rev is read into a throwaway index and listed from there.
     */
    matching(rev, pathspecs) {
      if (pathspecs.length === 0) return [];
      const folder = mkdtempSync(join(tmpdir(), "merge-template-"));
      try {
        const env = { GIT_INDEX_FILE: join(folder, "index") };
        run(["read-tree", rev], { env });
        return zeroSeparated(text(["ls-files", "-z", "--cached", "--full-name", "--", ...pathspecs], { env }));
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },

    /** Merge three texts; returns the result and whether it holds conflict markers. */
    mergeFile(ours, base, theirs, labels) {
      const folder = mkdtempSync(join(tmpdir(), "merge-template-"));
      try {
        const files = [ours, base, theirs].map((content, i) => {
          const file = join(folder, String(i));
          writeFileSync(file, content);
          return file;
        });
        const result = spawnSync(
          "git",
          ["merge-file", "-p", "--diff3", ...labels.flatMap((l) => ["-L", l]), ...files],
          {
            maxBuffer: 1024 * 1024 * 1024,
          },
        );
        if (result.error) throw result.error;
        // The exit code is the number of conflicts, up to 127; above that git failed.
        if (result.status === null || result.status > 127) {
          throw new Error(`git merge-file failed: ${result.stderr.toString().trim()}`);
        }
        return { data: result.stdout, conflicted: result.status > 0 };
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },
  };
}

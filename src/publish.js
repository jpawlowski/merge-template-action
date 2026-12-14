// Turn a merge into a commit on the sync branch and a pull request for it.
//
// The branch is the action's own: a run rebuilds it from the current state only while its head is still a commit of
// the action. Once someone pushes to it, the branch stays as it is and the pull request is told about the newer
// template commit instead.

import { GITLINK } from "./git.js";
import { UNCHANGED } from "./merge.js";

export const TRAILER = "Template-Commit";
export const BOT = { name: "github-actions[bot]", email: "41898282+github-actions[bot]@users.noreply.github.com" };
const BRANCH_REF = "refs/merge-template/branch";
const marker = (what, commit) => `<!-- merge-template-action ${what}=${commit} -->`;

/** The record after this merge. Paths held back keep the base they were last merged against. */
export function nextRecord(theirs, hold, { base, held }) {
  const next = Object.fromEntries(hold.map((spec) => [spec, held[spec] ?? base]));
  return Object.keys(next).length ? { commit: theirs, held: next } : { commit: theirs };
}

/** The template commit a commit of the action merged, or null for anyone else's commit. */
export function mergedTemplate(message) {
  return message.match(new RegExp(`^${TRAILER}: ([0-9a-f]{40})$`, "m"))?.[1] ?? null;
}

/**
 * The commit that applies the changes and the record on ours, or null where no file changes. Paths in heldBack and
 * changes that leave a file as it is are not applied.
 */
export function buildCommit(git, { ours, theirs, changes, heldBack, recordFile, record, title }) {
  const applied = changes.filter(({ path, kind }) => !UNCHANGED.has(kind) && !heldBack.has(path));
  if (applied.length === 0) return null;
  const entries = applied.map(({ path, result }) =>
    result
      ? {
          path,
          mode: result.mode,
          oid: result.mode === GITLINK ? result.data.toString() : git.hashObject(result.data),
        }
      : { path, oid: null },
  );
  entries.push({ path: recordFile, mode: "100644", oid: git.hashObject(`${JSON.stringify(record, null, 2)}\n`) });
  const tree = git.buildTree(ours, entries);
  return git.commitTree(tree, ours, `${title}\n\n${TRAILER}: ${theirs}\n`, BOT);
}

export function authEnv(url, token) {
  if (!token || !/^https?:\/\//.test(url)) return {};
  const header = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const key = `http.${new URL(url).origin}/.extraheader`;
  // The empty value first drops a header actions/checkout may have stored, which GitHub would see twice.
  return {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: key,
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: key,
    GIT_CONFIG_VALUE_1: header,
  };
}

/**
 * Push commit to the branch and open or update its pull request. Returns { state, pull } with state one of
 * created, updated, kept (someone pushed to the branch) or declined (a closed pull request had this template commit).
 */
export async function publish(git, client, options) {
  const { api, graphqlUrl, repository, remoteUrl, auth, branch, baseBranch, title, body, labels, draft } = options;
  const { ours, theirs, commit } = options;
  const pulls = `${api}/repos/${repository}/pulls`;
  const head = encodeURIComponent(`${repository.split("/")[0]}:${branch}`);
  const [open] = await client.get(`${pulls}?head=${head}&state=open`);

  let tip = commit;
  const current = git.remoteBranch(remoteUrl, branch, auth);
  if (current) {
    git.fetch(remoteUrl, branch, BRANCH_REF, auth);
    const merged = mergedTemplate(git.message(current));
    if (!merged) {
      if (open)
        await commentOnce(client, api, repository, open.number, marker("newer", theirs), newerNote(theirs, branch));
      return { state: "kept", pull: open ?? null };
    }
    if (merged === theirs && git.parent(current) === ours && git.treeOf(current) === git.treeOf(commit)) tip = current;
  }

  if (!open) {
    const closed = await client.get(`${pulls}?head=${head}&state=closed&per_page=20`);
    if (closed.some((pull) => !pull.merged_at && pull.body?.includes(marker("template-commit", theirs)))) {
      return { state: "declined", pull: null };
    }
  }

  if (tip !== current) git.push(remoteUrl, tip, branch, current, auth);
  const text = `${body}\n\n${marker("template-commit", theirs)}`.slice(0, 65000);

  if (open) {
    const pull = await client.patch(`${pulls}/${open.number}`, { title, body: text });
    if (draft && !open.draft) {
      await client.post(graphqlUrl, {
        query: "mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { clientMutationId } }",
        variables: { id: open.node_id },
      });
    }
    return { state: "updated", pull };
  }
  const pull = await client.post(pulls, { title, head: branch, base: baseBranch, body: text, draft });
  if (labels.length) await client.post(`${api}/repos/${repository}/issues/${pull.number}/labels`, { labels });
  return { state: "created", pull };
}

function newerNote(theirs, branch) {
  return [
    `The template has a newer commit, ${theirs.slice(0, 12)}. Commits were pushed to \`${branch}\` by hand, so this`,
    "run leaves the branch as it is. Merge or close this pull request, and the next run offers the newer commit.",
  ].join(" ");
}

async function commentOnce(client, api, repository, number, tag, text) {
  const url = `${api}/repos/${repository}/issues/${number}/comments`;
  const comments = await client.pages(`${url}?per_page=100`);
  if (comments.some((comment) => comment.body?.includes(tag))) return;
  await client.post(url, { body: `${text}\n\n${tag}` });
}

// Turn a merge into a commit on the sync branch and a pull request for it.
//
// The branch is the action's own: a run rebuilds it from the current state only while its head is still a commit of
// the action. Once someone pushes to it, the branch stays as it is and the pull request is told about the newer
// template commit instead.

import { GITLINK } from "./git.js";
import { UNCHANGED } from "./merge.js";

export const TRAILER = "Template-Commit";
const BOT = { name: "github-actions[bot]", email: "41898282+github-actions[bot]@users.noreply.github.com" };
const BRANCH_REF = "refs/merge-template/branch";
const marker = (what, commit) => `<!-- merge-template-action ${what}=${commit} -->`;

/** The template commit a commit of the action merged, or null for anyone else's commit. */
export function mergedTemplate(message) {
  return message.match(new RegExp(`^${TRAILER}: ([0-9a-f]{40})$`, "m"))?.[1] ?? null;
}

/**
 * The commit that applies the changes and the record on ours, or null where no file changes. Held changes and
 * changes that leave a file as it is are not applied.
 */
export function buildCommit(git, { ours, theirs, changes, recordFile, record, title }) {
  const applied = changes.filter(({ held, kind }) => !UNCHANGED.has(kind) && !held);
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
  // Some forges ignore the head filter and list every pull request, so the head is checked here as well.
  const isSync = (pull) => pull.head?.ref === branch && pull.head?.repo?.full_name === repository;
  const open = (await client.pages(`${pulls}?head=${head}&state=open&per_page=100`)).find(isSync);

  let tip = commit;
  const current = git.remoteBranch(remoteUrl, branch, auth);
  if (current) {
    git.fetch(remoteUrl, branch, BRANCH_REF, auth);
    // An amend or a cherry-pick keeps the trailer but not the committer, and is someone's own commit.
    const { author, committer } = git.emails(current);
    const merged = author === BOT.email && committer === BOT.email ? mergedTemplate(git.message(current)) : null;
    if (!merged) {
      if (open)
        await commentOnce(client, api, repository, open.number, marker("newer", theirs), newerNote(theirs, branch));
      return { state: "kept", pull: open ?? null };
    }
    if (merged === theirs && git.parent(current) === ours && git.treeOf(current) === git.treeOf(commit)) tip = current;
  }

  if (!open) {
    const closed = await client.pages(`${pulls}?head=${head}&state=closed&per_page=100`);
    const offered = (pull) => !pull.merged_at && pull.body?.includes(marker("template-commit", theirs));
    if (closed.some((pull) => isSync(pull) && offered(pull))) {
      return { state: "declined", pull: null };
    }
  }

  if (tip !== current) git.push(remoteUrl, tip, branch, current, auth);
  const text = `${body}\n\n${marker("template-commit", theirs)}`.slice(0, 65000);

  if (open) {
    const pull = await client.patch(`${pulls}/${open.number}`, { title, body: text });
    if (draft && !open.draft) {
      // GraphQL reports a refused mutation with status 200 and an errors list; a forge without GraphQL answers 404.
      const reason = await client
        .post(graphqlUrl, {
          query: "mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { clientMutationId } }",
          variables: { id: open.node_id },
        })
        .then(
          (answer) => answer?.errors?.[0]?.message,
          (error) => error.message,
        );
      if (reason)
        return { state: "updated", pull, warning: `#${open.number} has conflicts but stays ready: ${reason}` };
    }
    return { state: "updated", pull };
  }
  const create = (asDraft) => client.post(pulls, { title, head: branch, base: baseBranch, body: text, draft: asDraft });
  const warnings = [];
  let pull;
  try {
    pull = await create(draft);
  } catch (error) {
    // GitHub refuses drafts in a private repository on the Free plan with 422.
    if (!draft || error.status !== 422) throw error;
    warnings.push(`drafts are not available here (${error.message}); opened a ready pull request`);
    pull = await create(false);
  }
  if (draft && !pull.draft && !warnings.length) warnings.push("the forge opened a ready pull request, not a draft");
  if (labels.length) {
    await client
      .post(`${api}/repos/${repository}/issues/${pull.number}/labels`, { labels })
      .catch((error) => warnings.push(`labels not set: ${error.message}`));
  }
  if (draft && warnings.length) warnings[0] = `#${pull.number} has conflicts but is ready for review: ${warnings[0]}`;
  if (warnings.length) return { state: "created", pull, warning: warnings.join("; ") };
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

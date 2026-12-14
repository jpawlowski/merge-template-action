// Find the template commit this repository last took over: the base both sides of the merge are compared with.
//
// The record file names it once this action has run. Before that, the base is found the way the repository came to
// be: the last merged pull request of actions-template-sync names the template commit in its branch, and a copy made
// with "Use this template" starts with a commit whose tree is the template's at the time.

const SHA = /^[0-9a-f]{40}$/;
/** The head branch of an actions-template-sync pull request, which ends in the template's short commit id. */
export const SYNC_BRANCH = /(?:^|\/)template_sync_([0-9a-f]{7,40})$/;

/** The record in rev, as { commit, held }, or null where rev has none. held maps a pathspec to an older base. */
export function readRecord(git, rev, file) {
  const data = file && git.show(rev, file);
  if (!data) return null;
  let record;
  try {
    record = JSON.parse(data.toString("utf8"));
  } catch (error) {
    throw new Error(`${file}: ${error.message}`);
  }
  const held = record?.held ?? {};
  if (!SHA.test(record?.commit ?? "")) throw new Error(`${file}: commit must be a full commit id`);
  if (typeof held !== "object" || Array.isArray(held) || !Object.values(held).every((c) => SHA.test(c))) {
    throw new Error(`${file}: held must map pathspecs to full commit ids`);
  }
  return { commit: record.commit, held };
}

/** The template commits named by merged actions-template-sync pull requests, the last merged first. */
export async function syncPullRequests(client, apiUrl, repository) {
  const pulls = await client.pages(`${apiUrl}/repos/${repository}/pulls?state=closed&per_page=100`);
  return pulls
    .filter((pull) => pull.merged_at && pull.head?.repo?.full_name === repository)
    .sort((a, b) => b.merged_at.localeCompare(a.merged_at))
    .flatMap((pull) => {
      const prefix = pull.head.ref?.match(SYNC_BRANCH)?.[1];
      return prefix ? [{ number: pull.number, prefix }] : [];
    });
}

/**
 * The base for a merge of theirs into ours, as { commit, held, source }. Tried in order: the base input, the record,
 * the last merged actions-template-sync pull request, the tree of this repository's first commit.
 * pullRequests is a function returning syncPullRequests' answer, or null where no token is at hand.
 */
export async function findBase(git, { ours, theirs, input, record, pullRequests }) {
  const history = git.history(theirs);
  const inTemplate = new Set(history.map(({ commit }) => commit));
  const check = (commit, what) => {
    if (!inTemplate.has(commit)) throw new Error(`${what} ${commit} is not a commit of the template's history`);
    return commit;
  };

  if (input) {
    const commit = git.commit(input);
    return { commit: check(commit ?? input, "base"), held: {}, source: "the base input" };
  }
  if (record) {
    for (const [spec, commit] of Object.entries(record.held)) check(commit, `held base for ${spec}`);
    return { commit: check(record.commit, "the recorded base"), held: record.held, source: "the record" };
  }

  if (pullRequests) {
    for (const { number, prefix } of await pullRequests()) {
      const matches = history.filter(({ commit }) => commit.startsWith(prefix));
      if (matches.length === 1) return { commit: matches[0].commit, held: {}, source: `pull request #${number}` };
    }
  }

  if (git.isShallow()) {
    throw new Error("no base recorded, and this clone is shallow: check out with fetch-depth: 0, or set base");
  }
  const byTree = new Map();
  for (const { commit, tree } of [...history].reverse()) byTree.set(tree, commit);
  const found = git
    .roots(ours)
    .map((root) => ({ root, commit: byTree.get(git.treeOf(root)) }))
    .filter(({ commit }) => commit);
  if (found.length) {
    const newest = history.find(({ commit }) => found.some((f) => f.commit === commit));
    const { root } = found.find((f) => f.commit === newest.commit);
    return { commit: newest.commit, held: {}, source: `the first commit ${root.slice(0, 12)}` };
  }
  throw new Error(
    "no base found: no record, no merged template sync pull request, and the first commit matches no template commit; set base",
  );
}

/** The record after this merge. Paths held back keep the base they were last merged against. */
export function nextRecord(theirs, hold, { base, held }) {
  const next = Object.fromEntries(hold.map((spec) => [spec, held[spec] ?? base]));
  return Object.keys(next).length ? { commit: theirs, held: next } : { commit: theirs };
}

// Fetch the template, merge it three-way into the checked-out repository and report what the merge does.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { findBase, readRecord, syncPullRequests } from "./base.js";
import { createGit } from "./git.js";
import { createClient } from "./http.js";
import { CONFLICT, KINDS, NEEDS_A_LOOK, pathspecs, plan, UNCHANGED } from "./merge.js";
import { authEnv, buildCommit, nextRecord, publish } from "./publish.js";
import { createRunner } from "./runner.js";

const TEMPLATE_REF = "refs/merge-template/template";

export function templateUrl(template, serverUrl = "https://github.com") {
  if (/^[A-Za-z0-9][A-Za-z0-9-]*\/[\w.-]+$/.test(template)) return `${serverUrl.replace(/\/$/, "")}/${template}.git`;
  return template;
}

export function readReplacements(file) {
  if (!file) return {};
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  const pairs = parsed.pairs ?? [];
  const verbatim = parsed.verbatim ?? [];
  const isPair = (pair) => Array.isArray(pair) && pair.length === 2 && pair.every((n) => typeof n === "string");
  if (!Array.isArray(pairs) || !pairs.every(isPair)) throw new Error(`${file}: pairs must be [[old, new], ...]`);
  if (!Array.isArray(verbatim) || !verbatim.every((p) => typeof p === "string")) {
    throw new Error(`${file}: verbatim must be a list of pathspecs`);
  }
  return { pairs, verbatim };
}

export function summarize(changes, { base, theirs, source, heldBack = new Set() }) {
  const counts = Object.fromEntries(KINDS.map((kind) => [kind, 0]));
  for (const { kind } of changes) counts[kind]++;
  const rows = KINDS.filter((kind) => counts[kind]).map(
    (kind) => `| ${kind}${NEEDS_A_LOOK.has(kind) ? " ⚠️" : ""} | ${counts[kind]} |`,
  );
  const look = changes.filter(({ path, kind }) => NEEDS_A_LOOK.has(kind) && !heldBack.has(path));
  const held = changes.filter(({ path, kind }) => heldBack.has(path) && !UNCHANGED.has(kind));
  return [
    `### Template ${base.slice(0, 12)} → ${theirs.slice(0, 12)}`,
    "",
    `Base from ${source}.`,
    "",
    ...(rows.length ? ["| What happens | Files |", "| --- | ---: |", ...rows] : ["Nothing to merge."]),
    ...(look.length ? ["", "Needs a look:", "", ...look.map(({ path, kind }) => `- \`${path}\`: ${kind}`)] : []),
    ...(held.length
      ? ["", "Held back, offered again by a run that may change them:", "", ...held.map(({ path }) => `- \`${path}\``)]
      : []),
  ].join("\n");
}

export async function run(env, { cwd = process.cwd(), write, client: makeClient = createClient } = {}) {
  const runner = createRunner(env, write);
  try {
    const dryRun = runner.input("dry-run", "false").toLowerCase() === "true";
    const template = runner.input("template");
    if (!template) throw new Error("template is required");
    const git = createGit(cwd);
    const token = runner.input("github-token");
    const repository = env.GITHUB_REPOSITORY;
    const serverUrl = (env.GITHUB_SERVER_URL || "https://github.com").replace(/\/$/, "");
    const apiUrl = (env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "");
    const client = token && repository ? makeClient({ token }) : null;

    const theirs = git.fetch(
      templateUrl(template, serverUrl),
      runner.input("template-branch", "main") || "main",
      TEMPLATE_REF,
    );
    const ours = git.commit("HEAD");
    const recordFile = runner.input("record-file", ".templatesync.json");
    const record = readRecord(git, ours, recordFile);
    const {
      commit: base,
      held,
      source,
    } = await findBase(git, {
      ours,
      theirs,
      input: runner.input("base"),
      record,
      pullRequests: client && (() => syncPullRequests(client, apiUrl, repository)),
    });

    const ignoreFile = runner.input("ignore-file", ".templatesyncignore");
    const ignorePath = ignoreFile && join(cwd, ignoreFile);
    const ignore = ignorePath && existsSync(ignorePath) ? pathspecs(readFileSync(ignorePath, "utf8")) : [];
    if (recordFile) ignore.push(`:(literal)${recordFile}`);
    const replacementsFile = runner.input("replacements-file");
    const replacements = readReplacements(replacementsFile && join(cwd, replacementsFile));
    const hold = pathspecs(runner.input("hold"));
    const heldBack = new Set([ours, theirs, base].flatMap((rev) => git.matching(rev, hold)));

    const changes = plan(git, { ours, base, theirs, ignore, replacements, held });
    for (const { path, kind } of changes) {
      if (!UNCHANGED.has(kind) || NEEDS_A_LOOK.has(kind)) runner.info(`${kind}: ${path}`);
    }
    const summary = summarize(changes, { base, theirs, source, heldBack });
    const conflicts = changes.filter(({ path, kind }) => kind === CONFLICT && !heldBack.has(path)).length;
    runner.info(summary);
    runner.summary(summary);
    runner.output("changes", JSON.stringify(changes.map(({ path, kind }) => ({ path, kind }))));
    runner.output("conflicts", String(conflicts));
    runner.output(
      "needs-a-look",
      String(changes.filter(({ path, kind }) => NEEDS_A_LOOK.has(kind) && !heldBack.has(path)).length),
    );
    runner.output("template-commit", theirs);
    runner.output("base", base);
    runner.output("base-source", source);
    if (dryRun) return 0;

    if (!recordFile) throw new Error("record-file is required unless dry-run is true");
    if (!client) throw new Error("github-token and GITHUB_REPOSITORY are required unless dry-run is true");
    const title = runner.input("title", "chore: merge template updates") || "chore: merge template updates";
    const commit = buildCommit(git, {
      ours,
      theirs,
      changes,
      heldBack,
      recordFile,
      record: nextRecord(theirs, hold, { base, held }),
      title,
    });
    if (!commit) {
      runner.info("No file changes to propose.");
      return 0;
    }
    const remoteUrl = `${serverUrl}/${repository}.git`;
    const branch = runner.input("branch", "chore/template-sync") || "chore/template-sync";
    const { state, pull } = await publish(git, client, {
      api: apiUrl,
      graphqlUrl: env.GITHUB_GRAPHQL_URL || `${apiUrl}/graphql`,
      repository,
      remoteUrl,
      auth: authEnv(remoteUrl, token),
      branch,
      baseBranch: baseBranch(git, env),
      title,
      body: pullBody(summary, { branch, conflicts }),
      labels: runner
        .input("labels", "template-sync")
        .split(",")
        .map((l) => l.trim())
        .filter(Boolean),
      draft: conflicts > 0,
      ours,
      theirs,
      commit,
    });
    const messages = {
      created: `Opened ${pull?.html_url}`,
      updated: `Updated ${pull?.html_url}`,
      kept: `${branch} has commits pushed by hand; left as it is`,
      declined: `A closed pull request already offered template commit ${theirs.slice(0, 12)}; not offered again`,
    };
    runner.notice(messages[state]);
    runner.output("pull-request-state", state);
    if (pull) {
      runner.output("pull-request-number", String(pull.number));
      runner.output("pull-request-url", pull.html_url);
    }
    return 0;
  } catch (error) {
    runner.error(error.message);
    return 1;
  }
}

/** The branch the pull request goes into: the one the workflow runs on. */
function baseBranch(git, env) {
  if (env.GITHUB_REF?.startsWith("refs/heads/")) return env.GITHUB_REF.slice("refs/heads/".length);
  const name = git.currentBranch();
  if (!name) throw new Error("HEAD is not on a branch; check out the branch the pull request should go into");
  return name;
}

export function pullBody(summary, { branch, conflicts }) {
  return [
    summary,
    "",
    ...(conflicts
      ? [
          `**${conflicts} file${conflicts === 1 ? " has" : "s have"} conflict markers.** Resolve them on \`${branch}\` and mark this pull request ready for review.`,
          "",
        ]
      : []),
    `Commits you push to \`${branch}\` stay: later runs then leave the branch alone. Merging records the template commit, which the next run starts from.`,
  ].join("\n");
}

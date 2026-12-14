// Fetch the template, merge it three-way into the checked-out repository and report what the merge does.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createGit } from "./git.js";
import { CONFLICT, KINDS, NEEDS_A_LOOK, pathspecs, plan, UNCHANGED } from "./merge.js";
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

export function summarize(changes, { base, theirs }) {
  const counts = Object.fromEntries(KINDS.map((kind) => [kind, 0]));
  for (const { kind } of changes) counts[kind]++;
  const rows = KINDS.filter((kind) => counts[kind]).map(
    (kind) => `| ${kind}${NEEDS_A_LOOK.has(kind) ? " ⚠️" : ""} | ${counts[kind]} |`,
  );
  const look = changes.filter(({ kind }) => NEEDS_A_LOOK.has(kind));
  return [
    `### Template ${base.slice(0, 12)} → ${theirs.slice(0, 12)}`,
    "",
    ...(rows.length ? ["| What happens | Files |", "| --- | ---: |", ...rows] : ["Nothing to merge."]),
    ...(look.length ? ["", "Needs a look:", "", ...look.map(({ path, kind }) => `- \`${path}\`: ${kind}`)] : []),
  ].join("\n");
}

export async function run(env, { cwd = process.cwd(), write } = {}) {
  const runner = createRunner(env, write);
  try {
    const dryRun = runner.input("dry-run", "true").toLowerCase();
    if (dryRun !== "true") throw new Error("this version only does dry runs; set dry-run to true");
    const template = runner.input("template");
    if (!template) throw new Error("template is required");
    const git = createGit(cwd);

    const theirs = git.fetch(
      templateUrl(template, env.GITHUB_SERVER_URL),
      runner.input("template-branch", "main") || "main",
      TEMPLATE_REF,
    );
    const base = git.commit(runner.input("base"));
    if (!base || !git.isAncestor(base, theirs))
      throw new Error(`base ${runner.input("base")} is not a commit of the template`);
    const ours = git.commit("HEAD");

    const ignoreFile = runner.input("ignore-file", ".templatesyncignore");
    const ignorePath = ignoreFile && join(cwd, ignoreFile);
    const ignore = ignorePath && existsSync(ignorePath) ? pathspecs(readFileSync(ignorePath, "utf8")) : [];
    const replacementsFile = runner.input("replacements-file");
    const replacements = readReplacements(replacementsFile && join(cwd, replacementsFile));

    const changes = plan(git, { ours, base, theirs, ignore, replacements });
    for (const { path, kind } of changes) {
      if (!UNCHANGED.has(kind) || NEEDS_A_LOOK.has(kind)) runner.info(`${kind}: ${path}`);
    }
    const summary = summarize(changes, { base, theirs });
    runner.info(summary);
    runner.summary(summary);
    runner.output("changes", JSON.stringify(changes.map(({ path, kind }) => ({ path, kind }))));
    runner.output("conflicts", String(changes.filter(({ kind }) => kind === CONFLICT).length));
    runner.output("needs-a-look", String(changes.filter(({ kind }) => NEEDS_A_LOOK.has(kind)).length));
    runner.output("template-commit", theirs);
    return 0;
  } catch (error) {
    runner.error(error.message);
    return 1;
  }
}

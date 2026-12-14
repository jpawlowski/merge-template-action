// Decide, file by file, what a three-way merge of the template into this repository does.
//
// base is the template commit this repository last took over, theirs the template's current commit, ours this
// repository. Base and theirs are first rendered with this repository's names. A change only one side made wins; a
// change both made is merged; a deletion is carried over unless the other side changed the file.

import { GITLINK, SYMLINK } from "./git.js";

export const UPDATE = "update";
export const ADD = "add";
export const MERGE = "merge";
export const DELETE = "delete";
export const CONFLICT = "conflict";
export const KEEP_DELETED_UPSTREAM = "keep, deleted in the template";
export const STAY_DELETED_CHANGED = "stay deleted, changed in the template";
export const KEEP = "keep";
export const STAY_DELETED = "stay deleted";

/** In the order a summary lists them. */
export const KINDS = [
  UPDATE,
  ADD,
  MERGE,
  DELETE,
  CONFLICT,
  KEEP_DELETED_UPSTREAM,
  STAY_DELETED_CHANGED,
  KEEP,
  STAY_DELETED,
];
/** What a maintainer has to look at before merging. */
export const NEEDS_A_LOOK = new Set([CONFLICT, KEEP_DELETED_UPSTREAM, STAY_DELETED_CHANGED]);
/** What leaves the file as this repository has it, and so is only listed on request. */
export const UNCHANGED = new Set([KEEP, STAY_DELETED, KEEP_DELETED_UPSTREAM, STAY_DELETED_CHANGED]);

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** The content as text, or null for a binary file, a symlink or a submodule. */
export function textOf(file) {
  if (!file || file.mode === SYMLINK || file.mode === GITLINK || file.data.includes(0)) return null;
  try {
    return utf8.decode(file.data);
  } catch {
    return null;
  }
}

export const same = (a, b) => (a && b ? a.mode === b.mode && a.data.equals(b.data) : a === b);

/**
 * Decide one path from its three versions. Each is { mode, data } or null where that side has no file.
 * Returns { kind, result } with result null for no file, or null where there is nothing to do or say.
 */
export function decide(base, ours, theirs, { mergeFile, labels }) {
  if (same(ours, theirs) || (!base && !theirs)) return null;
  if (!theirs) {
    return same(ours, base) ? { kind: DELETE, result: null } : { kind: KEEP_DELETED_UPSTREAM, result: ours };
  }
  if (!ours) {
    if (!base) return { kind: ADD, result: theirs };
    return { kind: same(theirs, base) ? STAY_DELETED : STAY_DELETED_CHANGED, result: null };
  }
  if (same(ours, base)) return { kind: UPDATE, result: theirs };
  if (same(theirs, base)) return { kind: KEEP, result: ours };

  const texts = [textOf(ours), base ? textOf(base) : "", textOf(theirs)];
  if (texts.includes(null)) return { kind: CONFLICT, result: ours };
  // The template's mode wins where this repository kept the base's, as with any other change only one side made.
  const mode = base && ours.mode === base.mode ? theirs.mode : ours.mode;
  const { data, conflicted } = mergeFile(...texts.map((t) => Buffer.from(t, "utf8")), labels);
  return { kind: conflicted ? CONFLICT : MERGE, result: { mode, data } };
}

/** The pathspecs an ignore file names. Comments are stripped the way actions-template-sync strips them. */
export function pathspecs(text) {
  return text
    .replaceAll("\r", "")
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .map((line) => line.split("#", 1)[0].trim())
    .filter(Boolean);
}

/** Replace old names with new ones in a text; the longest old name goes first, so none is replaced inside another. */
export function createReplacer(pairs) {
  const ordered = [...pairs].filter(([old, now]) => old && old !== now).sort((a, b) => b[0].length - a[0].length);
  return (text) => ordered.reduce((result, [old, now]) => result.replaceAll(old, now), text);
}

/**
 * Replace the template's names with this repository's in a file's content. pairs is [[old, new], ...]. Paths in
 * verbatim, binary files and symlinks stay as they are.
 */
export function createRenderer(pairs, verbatim = new Set()) {
  const replace = createReplacer(pairs);
  return (path, file) => {
    const text = textOf(file);
    if (text === null || verbatim.has(path)) return file;
    const rendered = replace(text);
    return rendered === text ? file : { mode: file.mode, data: Buffer.from(rendered, "utf8") };
  };
}

/**
 * Every path the merge changes or has to report, sorted by path: [{ path, kind, base, held, ours, result }].
 * git reads the commits; replacements is { pairs, verbatim } with verbatim as pathspecs. held maps a pathspec to an
 * older base for the paths it matches, which an earlier run took over only up to that commit. hold names the
 * pathspecs this run must not change; their changes are marked held.
 */
export function plan(git, { ours, base, theirs, ignore = [], replacements = {}, held = {}, hold = [] }) {
  const replace = createReplacer(replacements.pairs ?? []);
  const templateRevs = [theirs, base, ...Object.values(held)];
  const verbatim = new Set(templateRevs.flatMap((rev) => git.matching(rev, replacements.verbatim ?? [])));
  // The template's paths carry its names too, as a directory named after it does; a verbatim path keeps its name.
  const rename = (rev) => (path) => (rev === ours || verbatim.has(path) ? path : replace(path));
  const trees = new Map();
  const tree = (rev) => {
    if (!trees.has(rev)) {
      const named = rename(rev);
      trees.set(rev, new Map([...git.tree(rev)].map(([path, entry]) => [named(path), entry])));
    }
    return trees.get(rev);
  };
  // A pathspec may name a template path by the template's name or by this repository's: both match.
  const matching = (rev, specs) =>
    rev === ours
      ? git.matching(rev, specs)
      : [...git.matching(rev, specs).map(rename(rev)), ...git.matchingFiles(tree(rev), specs)];
  const baseOf = new Map();
  for (const [spec, commit] of Object.entries(held)) {
    for (const path of [ours, commit, theirs].flatMap((rev) => matching(rev, [spec]))) {
      if (!baseOf.has(path)) baseOf.set(path, commit);
    }
  }
  const bases = [base, ...new Set(baseOf.values())];
  const skipped = new Set([ours, theirs, ...bases].flatMap((rev) => matching(rev, ignore)));
  const heldBack = new Set([ours, theirs, base].flatMap((rev) => matching(rev, hold)));
  const render = createRenderer(replacements.pairs ?? [], verbatim);
  const revs = [ours, theirs, ...bases];
  const paths = new Set(revs.flatMap((rev) => [...tree(rev).keys()]));
  const blobs = git.blobs(
    revs.flatMap((rev) => [...tree(rev).values()].filter(({ mode }) => mode !== GITLINK).map(({ oid }) => oid)),
  );
  const read = (rev, path) => {
    const entry = tree(rev).get(path);
    return entry && { mode: entry.mode, data: entry.mode === GITLINK ? Buffer.from(entry.oid) : blobs.get(entry.oid) };
  };
  const label = (rev) => `template ${rev.slice(0, 12)}`;

  const changes = [];
  for (const path of [...paths].sort()) {
    if (skipped.has(path)) continue;
    const from = baseOf.get(path) ?? base;
    const mine = read(ours, path);
    const merge = { mergeFile: git.mergeFile, labels: ["this repository", label(from), label(theirs)] };
    const decision = decide(render(path, read(from, path)), mine, render(path, read(theirs, path)), merge);
    if (decision) {
      changes.push({
        path,
        kind: decision.kind,
        base: from,
        held: heldBack.has(path),
        ours: mine,
        result: decision.result,
      });
    }
  }
  return changes;
}

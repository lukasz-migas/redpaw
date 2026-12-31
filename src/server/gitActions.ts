/**
 * The only operations that change a clone: stage whole files and commit, push, fetch,
 * fast-forward pull, switching or creating a branch, starting an issue's branch (in a clean
 * worktree or a new one), checking out a pull request, pruning a finished branch with its
 * worktree, pushing a release tag (ADR 0020), and merging the base branch into a pull request's
 * branch without committing, for its conflicts to be resolved in the editor. Nothing here force-pushes or discards changes, a
 * branch is deleted only once it is known to have landed (ADR 0018), and none of it runs a command
 * taken from a request (ADR 0007).
 */

import { execFile, spawn } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, globSync, statSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, rmdir, utimes } from "node:fs/promises";
import os from "node:os";
import path, { win32 } from "node:path";
import { localKey, worktreeDir } from "../shared/board.ts";
import { blobType, MAX_BLOB_BYTES } from "../shared/files.ts";
import {
  type BulkResult,
  type BulkSyncPreview,
  type BulkSyncTarget,
  EDITORS,
  type EditorId,
  type FileChange,
  type LocalRepo,
  type PreCommitResult,
  type PullConflicts,
  TERMINALS,
  type TerminalId,
  type WorktreeState,
} from "../shared/types.ts";
import { listRefs, MissingFile, readBlob } from "./commits.ts";
import {
  failureText,
  git,
  lastFetch,
  NO_PROMPT_ENV,
  networkEnv,
  parseSlug,
  parseStatus,
  parseWorktreeList,
  readTrackedClone,
  runProcess,
  succeeded,
} from "./git.ts";
import { commandText, noteCommand, Refusal } from "./history.ts";
import { checkSubmoduleWorktree } from "./pruneWorktree.ts";

/** Hooks, signing and network round trips can be slow. */
const WRITE_TIMEOUT_MS = 120_000;
/**
 * Commit and push run the hooks that take longest: pre-commit installing its environments on a
 * first run, a pre-push hook running the tests.
 */
const HOOKED_TIMEOUT_MS = 10 * 60_000;

const WRITE_ENV = {
  // hooks, LFS filters and partial clones may reach a remote too (fetch, push and pull also get networkEnv from git())
  ...NO_PROMPT_ENV,
  // file names from a request are names, never patterns
  GIT_LITERAL_PATHSPECS: "1",
};

/** Run a git write. A timeout stops its hooks with it (see `group` in git.ts). */
function write(
  cwd: string,
  args: string[],
  expectedBranch?: string,
  beforeNetwork?: () => Promise<void>,
  reflogAction?: string,
): Promise<string> {
  const timeout = args[0] === "commit" || args[0] === "push" ? HOOKED_TIMEOUT_MS : WRITE_TIMEOUT_MS;
  const env = reflogAction ? { ...WRITE_ENV, GIT_REFLOG_ACTION: reflogAction } : WRITE_ENV;
  return git(cwd, args, { timeout, env, group: true, expectedBranch, beforeNetwork });
}

/** Everything after the first `count` space-separated fields. Paths may contain spaces. */
function tail(record: string, count: number): string {
  let index = 0;
  for (let n = 0; n < count; n += 1) index = record.indexOf(" ", index) + 1;
  return record.slice(index);
}

function kindOf(xy: string): FileChange["kind"] {
  if (xy.includes("D")) return "deleted";
  if (xy.includes("R")) return "renamed";
  if (xy.includes("A") || xy.includes("C")) return "added";
  return "modified";
}

/** Parse `git status --porcelain=v2 -z` into one entry per changed path. */
export function parseChanges(output: string): FileChange[] {
  const records = output.split("\0");
  const changes: FileChange[] = [];
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i] ?? "";
    const type = record[0];
    if (type === "?") {
      changes.push({ path: record.slice(2), kind: "untracked", staged: false });
    } else if (type === "u") {
      changes.push({ path: tail(record, 10), kind: "conflicted", staged: false });
    } else if (type === "1" || type === "2") {
      const xy = record.slice(2, 4);
      const change: FileChange = {
        path: tail(record, type === "1" ? 8 : 9),
        kind: kindOf(xy),
        staged: xy[0] !== ".",
      };
      if (type === "2") {
        // The next record is the source path. A copy leaves its source alone.
        if (xy.includes("R")) change.from = records[i + 1] ?? "";
        i += 1;
      }
      changes.push(change);
    }
  }
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

/** Changed and untracked paths of a worktree, including individual files in new directories. */
export async function listChanges(cwd: string): Promise<FileChange[]> {
  return parseChanges(await git(cwd, ["status", "--porcelain=v2", "-z", "--untracked-files=all"]));
}

/** Untracked files of an untracked folder shown in one diff, at most. */
const MAX_FOLDER_FILES = 50;

/** Expand a folder using the real index and ignore rules. */
async function untrackedFiles(cwd: string, file: string): Promise<string[]> {
  if (!file.endsWith("/")) return [file];
  return (await git(cwd, ["ls-files", "-z", "--others", "--exclude-standard", "--", file], { env: WRITE_ENV }))
    .split("\0")
    .filter(Boolean);
}

/**
 * The diff of one changed path against HEAD, staged and unstaged parts together. The path must be
 * one `listChanges` reports. An untracked file shows as wholly added; an untracked folder as each
 * of its files added. Empty when git sees no textual change (a binary file, a mode change).
 */
export async function fileDiff(cwd: string, file: string): Promise<string> {
  const change = (await listChanges(cwd)).find((entry) => entry.path === file);
  if (!change) throw new Error(`Not a changed file: ${file}`);
  return diffForChange(cwd, change);
}

/** Diff a change already read from this worktree by `listChanges`. */
export async function diffForChange(cwd: string, change: FileChange): Promise<string> {
  const file = change.path;
  if (change.kind === "untracked") {
    const files = (await untrackedFiles(cwd, file)).slice(0, MAX_FOLDER_FILES);
    const patches = await Promise.all(
      files.map((name) =>
        git(cwd, ["diff", "--no-color", "--no-ext-diff", "--no-index", "--", "/dev/null", name], { okCodes: [1] }),
      ),
    );
    return patches.join("");
  }
  const hasHead = await git(cwd, ["rev-parse", "--verify", "-q", "HEAD"]).then(
    () => true,
    () => false,
  );
  // before the first commit, compare with the empty tree
  const base = hasHead ? "HEAD" : (await git(cwd, ["hash-object", "-t", "tree", "/dev/null"])).trim();
  const paths = change.from ? [change.from, file] : [file];
  return git(cwd, ["diff", "--no-color", "--no-ext-diff", "-M", base, "--", ...paths], { env: WRITE_ENV });
}

/**
 * A changed picture of a worktree, as it is in HEAD (under its old name if renamed) or as it is
 * on disk now. The path must be one `listChanges` reports; a link on disk is never followed.
 */
export async function worktreeBlob(cwd: string, file: string, side: "before" | "after"): Promise<Buffer> {
  if (!blobType(file)) throw new Error(`Not a file the diff can show: ${file}`);
  const change = (await listChanges(cwd)).find((entry) => entry.path === file);
  if (!change) throw new Error(`Not a changed file: ${file}`);
  if (side === "before") {
    if (change.kind === "untracked") throw new MissingFile(`${file} is new`);
    return readBlob(cwd, "HEAD", change.from ?? file);
  }
  if (change.kind === "deleted") throw new MissingFile(`${file} was deleted`);
  const full = path.resolve(cwd, file);
  if (path.relative(cwd, full).startsWith("..")) throw new Error(`Not inside the worktree: ${file}`);
  const stat = await lstat(full).catch(() => null);
  if (!stat?.isFile()) throw new MissingFile(`${file} is not a file on disk`);
  if (stat.size > MAX_BLOB_BYTES) throw new Error(`${file} is larger than ${MAX_BLOB_BYTES / 1024 / 1024} MB`);
  return readFile(full);
}

/** In-progress operations during which git refuses a partial (`--only`) commit. */
const WHOLE_INDEX_REFS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"];

/** Whether the worktree is concluding a merge, cherry-pick or revert, so a commit takes the whole index. */
async function needsWholeIndex(cwd: string): Promise<boolean> {
  const found = await Promise.all(
    WHOLE_INDEX_REFS.map((ref) =>
      git(cwd, ["rev-parse", "-q", "--verify", ref]).then(
        () => true,
        () => false,
      ),
    ),
  );
  return found.includes(true);
}

interface CommitSelection {
  paths: string[];
  tracked: string[];
  untracked: string[];
  removed: string[];
}

/** Resolve the requested files and include both sides of any rename. */
async function commitSelection(cwd: string, files: string[]): Promise<CommitSelection> {
  if (files.length === 0) throw new Error("No files selected");
  const changes = await listChanges(cwd);
  if (changes.some((change) => change.kind === "conflicted")) {
    throw new Error("This worktree has conflicts. Resolve them in your editor first.");
  }
  const known = new Map<string, FileChange | null>();
  for (const change of changes) known.set(change.path, known.has(change.path) ? null : change);
  const ambiguous = (file: string) =>
    new Error(
      `${file} is both deleted and untracked. Move the replacement aside or stage it before selecting this path.`,
    );
  const selection: CommitSelection = { paths: [], tracked: [], untracked: [], removed: [] };
  for (const file of files) {
    const change = known.get(file);
    if (change === null) throw ambiguous(file);
    if (!change) throw new Error(`Not a changed file: ${file}`);
    if (change.kind === "untracked") {
      const additions = await untrackedFiles(cwd, file);
      if (additions.length === 0) throw new Error(`No untracked files remain in ${file}`);
      const replacement = additions.find((name) => name !== file && known.has(name));
      if (replacement !== undefined) throw ambiguous(replacement);
      selection.paths.push(...additions);
      selection.untracked.push(...additions);
      continue;
    }
    selection.paths.push(file);
    if (change.kind === "deleted") selection.removed.push(file);
    else selection.tracked.push(file);
    if (change.from) {
      selection.paths.push(change.from);
      selection.removed.push(change.from);
    }
  }
  for (const change of changes) {
    const removed = change.from ?? (change.kind === "deleted" ? change.path : null);
    if (
      removed &&
      !selection.removed.includes(removed) &&
      selection.paths.some((file) => file.startsWith(`${removed}/`))
    ) {
      throw new Error(`Select the removal of ${removed} with the files that replace it.`);
    }
  }
  return selection;
}

/** Stage exact removals and preserve force-staged files without adding ignored directory contents. */
async function stageSelection(
  { tracked, untracked, removed }: CommitSelection,
  run: (args: string[]) => Promise<string>,
) {
  if (removed.length > 0) await run(["update-index", "--force-remove", "--", ...removed]);
  if (tracked.length > 0) await run(["update-index", "--add", "--remove", "--", ...tracked]);
  if (untracked.length > 0) await run(["add", "-A", "--", ...untracked]);
}

/**
 * Commit exactly the given files, whole. Each must be a path `listChanges` reports.
 * Changes staged for other files are left staged and are not part of the commit, except while
 * concluding a merge, cherry-pick or revert: git commits the whole index then, so whatever it
 * already staged (the cleanly merged files) is part of the commit too.
 */
export async function commit(cwd: string, files: string[], message: string): Promise<void> {
  if (!message.trim()) throw new Error("The commit message is empty");
  const selection = await commitSelection(cwd, files);
  if (await needsWholeIndex(cwd)) {
    // "cannot do a partial commit during a merge": stage the chosen files, then commit the index
    await stageSelection(selection, (args) => write(cwd, args));
    await write(cwd, ["commit", "-m", message]);
    return;
  }
  const { paths, untracked, removed } = selection;
  const replacedByDirectory = new Set<string>();
  for (const file of removed) {
    const existing = await lstat(path.join(cwd, file)).catch(() => null);
    if (existing?.isDirectory() && paths.some((selected) => selected.startsWith(`${file}/`))) {
      // Staging a child replaces the parent entry. A pathspec for the directory itself would
      // also select unchecked siblings and try to index the directory over the old file.
      replacedByDirectory.add(file);
    } else if (existing && !untracked.includes(file)) {
      throw new Error(
        `${file} is selected for removal but still exists on disk. Move it aside or commit the staged removal in the terminal.`,
      );
    }
  }
  // only untracked files need adding; --only takes tracked files straight from the worktree
  if (untracked.length > 0) await write(cwd, ["add", "--", ...untracked]);
  await write(cwd, [
    "commit",
    "--only",
    "-m",
    message,
    "--",
    ...paths.filter((file) => !replacedByDirectory.has(file)),
  ]);
}

/** Run pre-commit hooks on a temporary index populated with the files a commit would take. */
export async function runPreCommit(cwd: string, files: string[]): Promise<PreCommitResult> {
  const selection = await commitSelection(cwd, files);
  const folder = await mkdtemp(path.join(os.tmpdir(), "redpaw-pre-commit-"));
  const index = path.join(folder, "index");
  const env = { ...WRITE_ENV, GIT_INDEX_FILE: index, GIT_EDITOR: ":" };
  const prepare = { env, group: true, timeout: WRITE_TIMEOUT_MS };
  let output = "";
  try {
    if (await needsWholeIndex(cwd)) {
      const current = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
      await copyFile(current.trimEnd(), index);
    } else {
      const head = await git(cwd, ["rev-parse", "--verify", "-q", "HEAD"], { okCodes: [1] });
      await git(cwd, ["read-tree", head.trim() || "--empty"], prepare);
    }
    await stageSelection(selection, (args) => git(cwd, args, prepare));
    await git(cwd, ["hook", "run", "pre-commit"], {
      ...prepare,
      timeout: HOOKED_TIMEOUT_MS,
      onOutput: (text) => {
        output = text;
      },
    });
    return { output, error: null };
  } catch (error) {
    return { output, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** Push and return the current branch. Publish to origin under its own name when it has no upstream. */
export async function push(cwd: string): Promise<string> {
  const status = parseStatus(await git(cwd, ["status", "--porcelain=v2", "--branch"]));
  if (!status.branch) throw new Error("HEAD is detached, so there is no branch to push");
  await write(cwd, status.upstream ? ["push"] : ["push", "--set-upstream", "origin", status.branch]);
  return status.branch;
}

/**
 * Push HEAD or an explicit local branch to `branch` on origin. An explicit same-name push sets
 * the upstream. Never forces.
 */
export async function pushTo(cwd: string, branch: string, fromBranch?: string): Promise<void> {
  const from = fromBranch === undefined ? "HEAD" : `refs/heads/${fromBranch}`;
  const track = fromBranch === branch ? ["--set-upstream"] : [];
  await write(cwd, ["push", ...track, "origin", `${from}:refs/heads/${branch}`]);
}

/**
 * Switch a worktree to `branch`, or with `create`, start a new branch of that name at HEAD and
 * switch to it. Uncommitted changes come along; git refuses when they would be overwritten, so
 * nothing is lost. A remote branch (`origin/name`) becomes a local branch of the same name that
 * tracks it. Never forces and never merges (ADR 0016).
 */
export async function switchBranch(cwd: string, branch: string, create: boolean): Promise<void> {
  const refs = await listRefs(cwd);
  if (create) {
    await checkBranchName(cwd, branch);
    if (refs.local.includes(branch)) throw new Error(`A branch named ${branch} already exists`);
    await write(cwd, ["switch", "--create", branch]);
  } else if (refs.local.includes(branch)) {
    await write(cwd, ["switch", "--no-guess", branch]);
  } else if (refs.remote.includes(branch)) {
    await write(cwd, ["switch", "--track", branch]);
  } else {
    throw new Error(`No such branch: ${branch}`);
  }
}

/** Refuse a name `git check-ref-format --branch` would change, such as `@{-1}`, or one that reads as a flag. */
export async function checkBranchName(cwd: string, branch: string): Promise<void> {
  const valid = await git(cwd, ["check-ref-format", "--branch", branch]).then(
    (output) => output.trim() === branch,
    () => false,
  );
  if (!valid || branch.startsWith("-")) throw new Error(`Not a valid branch name: ${branch}`);
}

/** Tracked files with changes, ignoring changes inside submodules, which a switch leaves alone. */
async function hasTrackedChanges(cwd: string): Promise<boolean> {
  const changed = await git(cwd, ["status", "--porcelain", "--untracked-files=no", "--ignore-submodules=dirty"]);
  return changed.trim() !== "";
}

/**
 * Start `branch` from the default branch `base` of origin, after fetching origin (ADR 0017). It is
 * checked out in `worktree`, an existing worktree of the clone without changes to tracked files,
 * or, when that is null, in a new worktree next to the clone (`worktreeDir`). The branch has no
 * upstream. Refused when the name is taken, locally or on origin, or the new folder exists.
 * Returns where it is checked out and the commit it starts at.
 */
export async function startBranch(
  clone: string,
  worktree: string | null,
  branch: string,
  base: string,
): Promise<{ path: string; sha: string }> {
  await checkBranchName(clone, branch);
  if (worktree && (await hasTrackedChanges(worktree))) {
    throw new Error("This worktree has uncommitted changes. Commit or stash them, or start in a new worktree.");
  }
  const dir = worktree ?? worktreeDir(clone, branch);
  if (!worktree && existsSync(dir)) throw new Error(`${dir} already exists`);
  await write(clone, ["fetch", "origin"]);
  const refs = await listRefs(clone);
  if (refs.local.includes(branch)) throw new Error(`A branch named ${branch} already exists`);
  if (refs.remote.includes(`origin/${branch}`)) throw new Error(`origin already has a branch named ${branch}`);
  const start = `origin/${base}`;
  if (!refs.remote.includes(start)) throw new Error(`origin has no branch ${base}`);
  // --no-track: tracking origin/<base> would make a plain push go to the default branch
  if (worktree) await write(worktree, ["switch", "--no-track", "--create", branch, start]);
  else await write(clone, ["worktree", "add", "--no-track", "-b", branch, dir, start]);
  const sha = (await git(dir, ["rev-parse", "--verify", "HEAD"])).trim();
  return { path: dir, sha };
}

/** Local branches, remote-tracking branches and tags available as worktree starting refs. */
export async function worktreeRefs(clone: string): Promise<string[]> {
  const refs = await git(clone, [
    "for-each-ref",
    "--format=%(refname)%00%(symref)",
    "refs/heads",
    "refs/remotes",
    "refs/tags",
  ]);
  return refs.split("\n").flatMap((line) => {
    const [ref, symbolic] = line.split("\0");
    return ref && !symbolic ? [ref] : [];
  });
}

type PullStart = { slug: string; number: number; sha: string };

/** Add a worktree on a local branch, or create one at a ref, verified commit or PR head. */
export async function createWorktree(
  clone: string,
  branch: string,
  start: string | PullStart | { pinnedSha: string } | null,
): Promise<{ path: string }> {
  await checkBranchName(clone, branch);
  const dir = worktreeDir(clone, branch);
  const entries = parseWorktreeList(await git(clone, ["worktree", "list", "--porcelain"]));
  const checkedOut = entries.find((entry) => entry.branch === branch);
  if (checkedOut) throw new Refusal(`${branch} is already checked out in ${checkedOut.path}.`);
  if (entries.some((entry) => entry.path === dir)) throw new Refusal(`${dir} is already registered as a worktree.`);
  const exists = (await worktreeRefs(clone)).includes(`refs/heads/${branch}`);
  if (start === null && !exists) throw new Refusal(`The local branch ${branch} no longer exists.`);
  if (start !== null && exists) throw new Refusal(`A local branch named ${branch} already exists.`);

  try {
    await mkdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Refusal(`The destination ${dir} already exists.`);
    throw error;
  }
  try {
    if (start === null) {
      await write(clone, ["worktree", "add", "--no-guess-remote", "--", dir, branch]);
    } else {
      const sha =
        typeof start === "string"
          ? await resolveWorktreeStart(clone, start)
          : "pinnedSha" in start
            ? start.pinnedSha
            : await fetchPullStart(clone, start);
      await write(clone, ["worktree", "add", "--no-track", "-b", branch, "--", dir, sha]);
    }
  } catch (error) {
    // Only remove the empty directory we reserved. A failed checkout or hook can leave files.
    await rmdir(dir).catch(() => undefined);
    throw error;
  }
  return { path: dir };
}

async function resolveWorktreeStart(clone: string, ref: string): Promise<string> {
  if (ref !== "HEAD") {
    const valid =
      /^refs\/(heads|remotes|tags)\/.+/.test(ref) &&
      (await git(clone, ["check-ref-format", ref]).then(
        () => true,
        () => false,
      ));
    if (!valid) throw new Refusal("Choose a branch or tag from the selected clone.");
  }
  const sha = await git(clone, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).catch(() => "");
  if (!sha) throw new Refusal(`${ref} no longer points to a commit in the selected clone.`);
  return sha.trim();
}

async function fetchPullStart(clone: string, { slug, number, sha }: PullStart): Promise<string> {
  const origin = await git(clone, ["config", "--get", "remote.origin.url"]).catch(() => "");
  if (parseSlug(origin)?.toLowerCase() !== slug.toLowerCase()) {
    throw new Refusal("The selected clone's origin no longer matches this pull request's repository.");
  }
  // GitHub publishes the head in the base repository for fork and same-repository PRs alike.
  const ref = `refs/redpaw/worktree/${randomUUID()}`;
  try {
    await write(clone, [
      "fetch",
      "--no-write-fetch-head",
      "--no-tags",
      "--no-prune",
      "--no-recurse-submodules",
      "--refmap=",
      "origin",
      `refs/pull/${number}/head:${ref}`,
    ]);
    const fetched = (await git(clone, ["rev-parse", "--verify", ref])).trim();
    if (fetched !== sha) throw new Refusal("The pull request head changed. Reload the pull request and try again.");
  } finally {
    await write(clone, ["update-ref", "-d", ref]);
  }
  return sha;
}

/**
 * Remove a finished branch and its linked worktree (ADR 0018). Try ordinary Git removal first.
 * For the submodule refusal, check the entire checkout before retrying with one `--force`.
 * The caller has checked that `sha` landed. Check the branch tip and worktree again before
 * removing it, then check the tip before deleting the branch. Returns what was removed.
 */
export async function pruneBranch(
  clone: string,
  branch: string,
  sha: string,
  worktree: string | null,
): Promise<string> {
  const tip = async () =>
    (await git(clone, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`]).catch(() => "")).trim();
  if ((await tip()) !== sha) throw new Error(`${branch} has moved since it was checked`);
  if (worktree) {
    const checkHead = async () => {
      const head = (await git(worktree, ["symbolic-ref", "-q", "HEAD"]).catch(() => "")).trim();
      if (head !== `refs/heads/${branch}`) throw new Error(`The worktree is no longer on ${branch}`);
    };
    const remove = (force: boolean) =>
      git(
        clone,
        ["-c", "status.showUntrackedFiles=all", "worktree", "remove", ...(force ? ["--force"] : []), "--", worktree],
        {
          timeout: WRITE_TIMEOUT_MS,
          group: true,
          env: { ...WRITE_ENV, LC_ALL: "C" },
        },
      );
    await checkHead();
    try {
      await remove(false);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.message !== "fatal: working trees containing submodules cannot be moved or removed"
      ) {
        throw error;
      }
      await checkSubmoduleWorktree(worktree);
      if ((await tip()) !== sha) throw new Error(`${branch} has moved since it was checked`);
      await checkHead();
      await remove(true);
    }
  }
  if ((await tip()) !== sha) {
    throw new Error(
      worktree
        ? `Removed the worktree, but kept the branch: ${branch} moved while it was being removed`
        : `${branch} has moved since it was checked`,
    );
  }
  // -D because a squash-merged branch is not merged as far as git can see; the checks above stand
  // in for git's own, and git still refuses a branch checked out in any worktree
  await write(clone, ["branch", "-D", branch]);
  return worktree ? "Removed the worktree and the branch" : "Deleted the branch";
}

/**
 * Push a lightweight tag at `sha` to origin, without making a local one (ADR 0020); the next fetch
 * brings it down. Only that tag: `--no-follow-tags` keeps `push.followTags` from sending other
 * tags along. Never forces, so a tag already on origin is never moved. The checks on the name come
 * first (newTagProblem in releases.ts).
 */
export async function pushTag(cwd: string, sha: string, tag: string): Promise<void> {
  await write(cwd, ["push", "--no-follow-tags", "origin", `${sha}:refs/tags/${tag}`]);
}

/** Fetch every remote of a repo. */
export async function fetchRepo(cwd: string, beforeNetwork?: () => Promise<void>): Promise<void> {
  await write(cwd, ["fetch", "--all"], undefined, beforeNetwork);
}

/**
 * Fetch every remote of a repo in the background (ADR 0030). FETCH_HEAD keeps its content, since a
 * command the user started may be about to read it (pullConflicts); only its time moves, which the
 * release train shows as when the clone was last fetched.
 */
export async function backgroundFetch(cwd: string): Promise<void> {
  await write(cwd, ["fetch", "--all", "--no-write-fetch-head"]);
  const file = path.resolve(cwd, (await git(cwd, ["rev-parse", "--git-path", "FETCH_HEAD"])).trim());
  const now = new Date();
  await utimes(file, now, now).catch(() => undefined); // never fetched by hand: there is no FETCH_HEAD
}

/** Fast-forward the current branch, checking its name when supplied. Returns git's one-line summary. */
export async function pull(
  cwd: string,
  expectedBranch?: string,
  beforeNetwork?: () => Promise<void>,
  reflogAction?: string,
): Promise<string> {
  const output = await write(cwd, ["pull", "--ff-only"], expectedBranch, beforeNetwork, reflogAction);
  return (
    output
      .split("\n")
      .find((line) => line.trim() !== "")
      ?.trim() ?? "Done"
  );
}

/**
 * Fast-forward a local branch that no worktree has checked out to its upstream, by fetching the
 * upstream into it. Git refuses when the branch is checked out somewhere or the move is not a
 * fast-forward, so local commits on it are never lost.
 */
export async function pullBranch(
  clone: string,
  branch: string,
  beforeNetwork?: (remote: string, ref: string) => Promise<void>,
  reflogAction?: string,
): Promise<void> {
  const [remote = "", ref = ""] = (
    await git(clone, [
      "for-each-ref",
      "--format=%(upstream:remotename)%00%(upstream:remoteref)",
      `refs/heads/${branch}`,
    ])
  )
    .trim()
    .split("\0");
  if (!remote || !ref) throw new Error(`${branch} has no upstream branch to pull from`);
  await write(
    clone,
    ["fetch", "--no-tags", remote, `${ref}:refs/heads/${branch}`],
    undefined,
    beforeNetwork ? () => beforeNetwork(remote, ref) : undefined,
    reflogAction,
  );
}

const syncKey = randomBytes(32);

/** Bind the confirmation to effective remote config without exposing URLs or credentials. */
async function syncConfirmation(cwd: string) {
  const config = await git(cwd, ["config", "--null", "--get-regexp", "^(remote\\.|url\\..*\\.insteadof$)"], {
    okCodes: [1],
  });
  return (refs?: unknown[]) =>
    createHmac("sha256", syncKey)
      .update(JSON.stringify([cwd, config, refs]))
      .digest("hex");
}

/** The compared tips and tracking configuration, read from local refs only. */
async function syncRefs(cwd: string, branch: string) {
  const local = `refs/heads/${branch}`;
  const read = { env: { GIT_NO_LAZY_FETCH: "1" } };
  const output = await git(
    cwd,
    [
      "for-each-ref",
      "--format=%(refname)%00%(objectname)%00%(upstream)%00%(upstream:short)%00%(upstream:remotename)%00%(upstream:remoteref)",
      local,
    ],
    read,
  );
  const [, head, upstreamRef, upstream, remote, remoteRef] =
    output
      .split("\n")
      .find((line) => line.startsWith(`${local}\0`))
      ?.split("\0") ?? [];
  if (!head || !upstreamRef || !remote || !remoteRef) return { upstream: upstream || null, refs: null };
  const tip = (await git(cwd, ["rev-parse", "--verify", "--end-of-options", upstreamRef], read).catch(() => "")).trim();
  if (!tip) return { upstream: upstream || null, refs: null };
  const count = (
    await git(cwd, ["rev-list", "--left-right", "--count", `${head}...${tip}`], read).catch(() => "")
  ).trim();
  const pair = /^(\d+)\s+(\d+)$/.exec(count);
  const confirm = await syncConfirmation(cwd);
  const atTip = (oid: string) => confirm([branch, head, upstreamRef, oid, remote, remoteRef]);
  return {
    upstream: upstream || null,
    ahead: pair ? Number(pair[1]) : null,
    behind: pair ? Number(pair[2]) : null,
    refs: atTip(tip),
    atTip,
    tip,
    upstreamRef,
    remote,
    remoteRef,
  };
}

/** Reconstruct the preview only across upstream updates made by this run's own pulls. */
async function matchesBatchFetch(
  cwd: string,
  state: Awaited<ReturnType<typeof syncRefs>>,
  refs: string | null,
  action: string,
): Promise<boolean> {
  if (!state.atTip || !state.upstreamRef.startsWith("refs/remotes/")) return false;
  const { upstreamRef, atTip } = state;
  const lines = (
    await git(cwd, ["reflog", "show", "--format=%H%x00%gs", upstreamRef], {
      env: { GIT_NO_LAZY_FETCH: "1" },
    }).catch(() => "")
  )
    .trimEnd()
    .split("\n");
  if (!lines[0]?.startsWith(`${state.tip}\0`)) return false;
  let updates = 0;
  for (const line of lines) {
    if (!line.split("\0")[1]?.startsWith(`${action}: `)) break;
    updates += 1;
    const prior =
      lines[updates]?.split("\0")[0] ??
      (await git(cwd, ["rev-parse", "--verify", `${upstreamRef}@{${updates}}`]).catch(() => "")).trim();
    if (prior && atTip(prior) === refs) return true;
  }
  return false;
}

/** Preview tracked clones and their pull targets, comparing only local refs. */
export async function bulkSyncPreview(
  action: "fetch" | "pull",
  repos: LocalRepo[],
  staleAfterMs: number,
): Promise<BulkSyncPreview[]> {
  const now = Date.now();
  const rows = await Promise.all(
    repos.map(async (repo): Promise<BulkSyncPreview[]> => {
      const clone = repo.path;
      const layout =
        repo.origin && !repo.error ? await readTrackedClone(clone, action === "pull").catch(() => null) : null;
      const fetchedAt = layout
        ? (
            await Promise.all(
              [
                clone,
                ...layout.worktrees.filter((worktree) => worktree.path !== clone).map((worktree) => worktree.path),
              ].map(lastFetch),
            )
          ).reduce<string | null>((latest, date) => (date && (!latest || date > latest) ? date : latest), null)
        : null;
      const stale = fetchedAt !== null && now - Date.parse(fetchedAt) > staleAfterMs;
      const blocked =
        repo.error || (repo.origin && !layout)
          ? "The clone could not be read"
          : !layout?.origin
            ? "No origin remote"
            : localKey(layout) !== localKey(repo)
              ? "The clone's origin changed"
              : null;
      const name = repo.slug ?? repo.name;
      const preview = async (
        kind: BulkSyncTarget["kind"],
        path: string,
        branch: string | null,
        problem: string | null,
      ): Promise<BulkSyncPreview> => {
        const state = branch && !blocked ? await syncRefs(path, branch).catch(() => null) : null;
        let skip = problem;
        const refs =
          kind === "clone" && !skip
            ? ((await syncConfirmation(path).catch(() => null))?.() ?? null)
            : (state?.refs ?? null);
        if (kind === "clone" && !skip && !refs) skip = "The remote configuration could not be read";
        if (!skip && kind !== "clone") {
          if (!branch) skip = "Detached HEAD";
          else if (!state) skip = "The branch refs could not be read";
          else if (!state.refs)
            skip = state.upstream ? "Upstream ref is unavailable locally" : "No usable upstream branch";
          else if (state.ahead && state.behind) skip = "Branch and upstream have diverged";
        }
        return {
          target: { kind, path, clone, branch, refs },
          name,
          upstream: state?.upstream ?? null,
          ahead: state?.ahead ?? null,
          behind: state?.behind ?? null,
          fetchedAt,
          stale,
          skip,
        };
      };
      if (action === "fetch") return [await preview("clone", clone, null, blocked)];
      const targets = repo.worktrees.map((worktree) => {
        const fresh = layout?.worktrees.find((entry) => entry.path === worktree.path);
        const problem =
          blocked ??
          (!fresh
            ? "The worktree is missing"
            : worktree.error
              ? "The worktree could not be read"
              : worktree.conflicted
                ? "Unresolved conflicts"
                : null);
        return preview("worktree", worktree.path, fresh?.branch ?? null, problem);
      });
      const idle = layout?.idleDefault ?? repo.idleDefault;
      if (idle)
        targets.push(
          preview(
            "default",
            clone,
            idle.name,
            blocked ?? (layout?.idleDefault ? null : "The default branch is no longer idle"),
          ),
        );
      return Promise.all(targets);
    }),
  );
  return rows.flat();
}

/** Run a selected target after checking the clone, checkout and compared refs in its network slot. */
async function syncSelectedTarget(
  target: BulkSyncTarget,
  repo: LocalRepo,
  checkScope: () => void,
  reflogAction: string,
): Promise<string> {
  const read = async () => {
    checkScope();
    const actual = await readTrackedClone(repo.path, target.kind === "default").catch(() => {
      throw new Refusal("The tracked clone is missing or could not be read");
    });
    if (!actual.origin || localKey(actual) !== localKey(repo)) throw new Refusal("The clone's origin changed");
    return actual;
  };
  if (target.kind === "clone") {
    await fetchRepo(repo.path, async () => {
      await read();
      const confirm = await syncConfirmation(repo.path);
      if (confirm() !== target.refs) throw new Refusal("The remote configuration changed since preview");
      checkScope();
    });
    return "Fetched";
  }
  const { branch } = target;
  if (!branch) throw new Refusal("Select a branch to pull");
  const validate = async () => {
    const actual = await read();
    const worktree = target.kind === "worktree" ? actual.worktrees.find((entry) => entry.path === target.path) : null;
    if (target.kind === "worktree" && !worktree) {
      throw new Refusal("The selected worktree is missing or could not be read");
    }
    if (target.kind === "default" && actual.idleDefault?.name !== branch) {
      throw new Refusal("The selected default branch is checked out, missing, or no longer the default");
    }
    if (worktree && worktree.branch !== branch) throw new Refusal(`The worktree is no longer on ${branch}`);
    if (worktree) {
      const [root, worktreeGit] = (
        await git(worktree.path, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"])
      )
        .trimEnd()
        .split("\n");
      const cloneGit = (await git(repo.path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trimEnd();
      if (root !== worktree.path || worktreeGit !== cloneGit)
        throw new Refusal("The worktree no longer belongs to this clone");
      const status = await git(worktree.path, ["status", "--porcelain=v2", "--untracked-files=no"], {
        env: { GIT_NO_LAZY_FETCH: "1" },
      });
      if (parseStatus(status).conflicted) throw new Refusal("The worktree has unresolved conflicts");
    }
    const cwd = worktree?.path ?? repo.path;
    const refs = await syncRefs(cwd, branch);
    if (!refs.refs) throw new Refusal("The selected branch no longer has a usable upstream");
    if (refs.refs !== target.refs && !(await matchesBatchFetch(cwd, refs, target.refs, reflogAction))) {
      throw new Refusal("The branch, upstream, remote configuration or compared tips changed since preview");
    }
    if (refs.ahead && refs.behind) throw new Refusal("Branch and upstream have diverged");
    checkScope();
    return refs;
  };
  if (target.kind === "worktree")
    return pull(
      target.path,
      branch,
      async () => {
        await validate();
      },
      reflogAction,
    );
  // Read the configured upstream before preparing the fetch and confirm that the prepared
  // arguments still match when the write gets its network slot.
  const expected = await validate();
  await pullBranch(
    repo.path,
    branch,
    async (remote, ref) => {
      await validate();
      if (remote !== expected.remote || ref !== expected.remoteRef) throw new Refusal("The selected upstream changed");
    },
    reflogAction,
  );
  return "Pulled";
}

/**
 * Execute only the confirmed targets. Run a clone's targets in sequence because they share refs,
 * and report each outcome immediately without letting it stop the rest.
 */
export async function bulk(
  selection: Map<string, BulkSyncTarget[]>,
  resolve: (target: BulkSyncTarget) => { repo: LocalRepo; worktree: WorktreeState | null },
  around: (
    target: BulkSyncTarget,
    repo: LocalRepo,
    worktree: WorktreeState | null,
    run: () => Promise<string>,
  ) => Promise<string>,
  onResult: (result: BulkResult) => Promise<void>,
): Promise<void> {
  await Promise.all(
    [...selection.values()].map(async (targets) => {
      const reflogAction = `redpaw bulk pull ${randomUUID()}`;
      for (const target of targets) {
        const { path: dir, clone, branch } = target;
        const qualifier = branch ? ` (${branch}${target.kind === "default" ? ", idle default" : ""})` : "";
        const result: BulkResult = {
          path: dir,
          clone,
          name: `${path.basename(clone)}${qualifier}`,
          ok: false,
          message: "",
        };
        try {
          const { repo, worktree } = resolve(target);
          result.name = `${repo.slug ?? repo.name}${qualifier}`;
          result.message = await around(target, repo, worktree, () =>
            syncSelectedTarget(target, repo, () => resolve(target), reflogAction),
          );
          result.ok = true;
        } catch (error) {
          result.message = error instanceof Error ? error.message : String(error);
          if (error instanceof Refusal) result.skipped = true;
        }
        await onResult(result);
      }
    }),
  );
}

/**
 * Check out a pull request in a clone with `gh pr checkout`, which also handles forks. Refused
 * while tracked files have changes: they would be carried over to the pull request's branch.
 * Changes inside a submodule do not count, since a checkout leaves them where they are. `slug` is
 * the repo on GitHub the pull request belongs to.
 */
export async function checkoutPull(cwd: string, number: number, slug: string): Promise<void> {
  if (await hasTrackedChanges(cwd)) {
    throw new Error("This clone has uncommitted changes. Commit or stash them first.");
  }
  // the repo is named: in a clone with several remotes (a fork and its upstream) gh may otherwise
  // look the number up in another repo
  const args = ["pr", "checkout", String(number), "--repo", slug];
  // gh fetches with git, so it gets what git's own network commands get
  const env = await networkEnv(cwd, { ...WRITE_ENV, GH_PROMPT_DISABLED: "1" });
  const done = noteCommand(() => commandText("gh", args));
  // in a group, like a git write: without a terminal for ssh to ask on, and a timeout stops the
  // git and ssh that gh started too
  const outcome = await runProcess("gh", args, cwd, {
    timeout: WRITE_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
    env,
    group: true,
  });
  done(succeeded(outcome));
  if (!succeeded(outcome)) throw new Error(failureText(outcome, "gh pr checkout", WRITE_TIMEOUT_MS));
}

/** The paths of NUL-separated git output, without the empty ends. */
function nulList(output: string): string[] {
  return output.split("\0").filter((entry) => entry !== "");
}

/** The files of a worktree that a merge left unmerged. */
async function unmergedFiles(cwd: string): Promise<string[]> {
  return nulList(await git(cwd, ["diff", "--name-only", "--diff-filter=U", "-z"]));
}

/** The remote-tracking ref of origin's branch `baseRef`, once the name is known to be a branch name. */
async function baseRefspec(cwd: string, baseRef: string): Promise<string> {
  if (baseRef.startsWith("-")) throw new Error(`Not a branch name: ${baseRef}`);
  await git(cwd, ["check-ref-format", "--branch", baseRef]);
  return `refs/remotes/origin/${baseRef}`;
}

/** Whether a merge is under way in the worktree, conflicts resolved or not. */
async function merging(cwd: string): Promise<boolean> {
  return git(cwd, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).then(
    () => true,
    () => false,
  );
}

/**
 * Merge origin's branch `baseRef`, fetched first, into the branch checked out in `cwd`, stopping
 * before the commit (`--no-commit --no-ff`), so conflicts stay in the files with their markers for
 * an editor to resolve and the user commits the result. HEAD must be `headSha`, the pull request's
 * head on GitHub, so the merge lands on that branch as it is there. Refused as well on a detached
 * HEAD (which a rebase leaves), on the base branch itself, while tracked files have changes, while
 * a merge, cherry-pick or revert is in progress, and when the base is already merged in. Returns
 * the files left unmerged; `git merge --abort` undoes it.
 */
export async function mergeBaseInto(cwd: string, baseRef: string, headSha: string): Promise<PullConflicts> {
  const base = await baseRefspec(cwd, baseRef);
  const branch = (await git(cwd, ["symbolic-ref", "-q", "--short", "HEAD"]).catch(() => "")).trim();
  if (!branch) throw new Error("No branch is checked out here; finish or abort the rebase first.");
  if (branch === baseRef) {
    throw new Error(`This worktree has ${baseRef} itself checked out; check out the pull request's branch.`);
  }
  const head = (await git(cwd, ["rev-parse", "HEAD"])).trim();
  if (head !== headSha) {
    throw new Error(
      `This worktree is at ${head.slice(0, 7)}, but the pull request's head is ${headSha.slice(0, 7)}. Pull or push first so they match.`,
    );
  }
  if (await needsWholeIndex(cwd)) throw new Error("A merge, cherry-pick or revert is already in progress here.");
  if (await hasTrackedChanges(cwd)) {
    throw new Error("This worktree has uncommitted changes. Commit or stash them first.");
  }
  await write(cwd, ["fetch", "--no-tags", "origin", `+refs/heads/${baseRef}:${base}`]);
  try {
    await write(cwd, ["merge", "--no-commit", "--no-ff", base]);
  } catch (error) {
    // a merge with conflicts fails too, and is what this is for
    const unmerged = await unmergedFiles(cwd);
    if (unmerged.length === 0) throw error;
    return { files: unmerged, inProgress: true };
  }
  // "Already up to date" succeeds without starting a merge
  if (!(await merging(cwd))) throw new Error(`${branch} already has origin/${baseRef} merged in; push it.`);
  return { files: [], inProgress: true };
}

/**
 * The files a pull request conflicts on with its base branch `baseRef`. A worktree at the pull
 * request's head that is mid-merge answers with its unmerged files, which hold the conflict
 * markers, and with none once they are all resolved. Otherwise the base branch and the pull
 * request's current head are fetched from origin and merged in memory with `git merge-tree`, which
 * leaves every worktree and index alone.
 */
export async function pullConflicts(
  clone: string,
  worktree: string | null,
  number: number,
  baseRef: string,
): Promise<PullConflicts> {
  if (worktree && (await merging(worktree))) return { files: await unmergedFiles(worktree), inProgress: true };
  const base = await baseRefspec(clone, baseRef);
  await write(clone, ["fetch", "--no-tags", "origin", `+refs/heads/${baseRef}:${base}`]);
  // refs/pull/N/head also brings down the head of a pull request from a fork, and is its head
  // now, even when the page that asked shows an older one
  await write(clone, ["fetch", "--no-tags", "origin", `refs/pull/${number}/head`]);
  const head = (await git(clone, ["rev-parse", "FETCH_HEAD"])).trim();
  // exit code 1 means the merge has conflicts; the first entry is the tree it wrote
  const output = await git(clone, ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", base, head], {
    okCodes: [1],
  });
  return { files: [...new Set(nulList(output).slice(1))], inProgress: false };
}

const MAC_APP: Record<EditorId | TerminalId, string> = {
  vscode: "Visual Studio Code",
  cursor: "Cursor",
  zed: "Zed",
  pycharm: "PyCharm",
  terminal: "Terminal",
  iterm: "iTerm",
  ghostty: "Ghostty",
  warp: "Warp",
};

const EDITOR_COMMAND: Record<EditorId, string> = {
  vscode: "code",
  cursor: "cursor",
  zed: "zed",
  pycharm: "pycharm",
};

const WINDOWS_APP = {
  vscode: { exe: "Code.exe", install: "Microsoft VS Code/Code.exe" },
  cursor: { exe: "Cursor.exe", install: "Cursor/Cursor.exe" },
  zed: { exe: "zed.exe", install: "Zed/bin/zed.exe" },
  pycharm: { exe: "pycharm64.exe", install: "PyCharm*/bin/pycharm64.exe" },
  warp: { exe: "warp.exe", install: "Warp/warp.exe" },
} as const;

/** Use absolute PATH entries so a worktree cannot supply the executable being launched. */
function windowsPath(): string[] {
  return (process.env.PATH ?? "")
    .split(win32.delimiter)
    .map((dir) => dir.replace(/^"(.*)"$/, "$1"))
    .filter((dir) => win32.parse(dir).root.length > 1 && win32.isAbsolute(dir));
}

/** Check the entry itself. Store apps such as Windows Terminal use execution aliases. */
function windowsExecutableExists(file: string): boolean {
  try {
    accessSync(file);
    return true;
  } catch {
    return false;
  }
}

function windowsApp(app: keyof typeof WINDOWS_APP): string {
  const { exe, install } = WINDOWS_APP[app];
  const dirs = windowsPath();
  const candidates = dirs.map((dir) => win32.join(dir, exe));
  if (app === "vscode") {
    // VS Code adds its bin directory (which contains code.cmd) to PATH.
    candidates.push(
      ...dirs.filter((dir) => win32.basename(dir).toLowerCase() === "bin").map((dir) => win32.join(dir, "..", exe)),
    );
  }
  const fromPath = candidates.find(windowsExecutableExists);
  if (fromPath) return fromPath;

  const local = process.env.LOCALAPPDATA;
  const programFiles = process.env.ProgramFiles;
  const roots = [local && win32.join(local, "Programs"), programFiles].filter((dir): dir is string => !!dir);
  for (const root of roots) {
    if (app === "pycharm") {
      // Toolbox installs under Programs. Standalone installs are usually under Program Files/JetBrains.
      const base = root === programFiles ? win32.join(root, "JetBrains") : root;
      const match = globSync(install, { cwd: base }).sort().at(-1);
      if (match) return win32.join(base, match);
    } else {
      const candidate = win32.join(root, install);
      if (windowsExecutableExists(candidate)) return candidate;
    }
  }
  const name = app === "warp" ? TERMINALS.warp : EDITORS[app];
  throw new Error(`Could not find ${name}. Add the folder containing ${exe} to PATH and restart redpaw.`);
}

/** Look in PATH and common launcher directories that the tray's environment can miss. */
function linuxExecutable(...names: string[]): string | undefined {
  const dirs = [
    ...(process.env.PATH ?? "/usr/bin:/bin").split(path.delimiter),
    path.join(os.homedir(), ".local", "bin"),
    "/snap/bin",
  ];
  for (const dir of dirs.filter(path.isAbsolute)) {
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        if (!statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
        accessSync(file, constants.X_OK);
        return file;
      } catch {
        // Continue past entries that are inaccessible or cannot be executed.
      }
    }
  }
}

function editorCommand(app: EditorId): string {
  if (process.platform === "win32") return windowsApp(app);
  const command = EDITOR_COMMAND[app];
  if (process.platform !== "linux") return command;
  const launchers =
    app === "pycharm" ? [command, "pycharm.sh", "pycharm-professional", "pycharm-community"] : [command];
  const executable = linuxExecutable(...launchers);
  if (executable) return executable;
  throw new Error(`Could not find ${EDITORS[app]}. Add its launcher to PATH and restart redpaw.`);
}

function launchDetached(command: string, args: string[], cwd: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { cwd, detached: true, stdio: "ignore" });
    child.once("error", (error) => reject(new Error(`Could not start ${command}: ${error.message}`)));
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

function runLauncher(command: string, args: string[], cwd?: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    execFile(command, args, { cwd, timeout: 10_000, windowsHide: true }, (error, _stdout, stderr) =>
      error ? reject(new Error(stderr.trim() || error.message)) : resolve(),
    );
  });
}

async function openWindowsTerminal(dir: string): Promise<void> {
  const local = process.env.LOCALAPPDATA;
  const dirs = windowsPath();
  if (local) dirs.push(win32.join(local, "Microsoft", "WindowsApps"));
  const terminal = dirs.map((folder) => win32.join(folder, "wt.exe")).find(windowsExecutableExists);
  if (terminal) {
    try {
      // Terminal resolves "." against the caller's directory. It parses semicolons in arguments.
      return await launchDetached(terminal, ["new-tab", "--startingDirectory", "."], dir);
    } catch {
      // The alias can exist even when Windows cannot start the app.
    }
  }
  const powershell = win32.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  // Start-Process creates a visible console from either the CLI or the windowless tray server.
  return runLauncher(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Start-Process -FilePath (Join-Path $PSHOME powershell.exe) -WorkingDirectory (Get-Location).ProviderPath -ErrorAction Stop",
    ],
    dir,
  );
}

async function openLinuxTerminal(dir: string, app: TerminalId): Promise<void> {
  const workingDirectory = `--working-directory=${dir}`;
  const ghosttyArgs = ["--gtk-single-instance=false", workingDirectory];
  if (app === "ghostty" || app === "warp") {
    const executable = linuxExecutable(app === "ghostty" ? "ghostty" : "warp-terminal");
    if (!executable) throw new Error(`Could not find ${TERMINALS[app]}. Add its launcher to PATH and restart redpaw.`);
    return launchDetached(executable, app === "ghostty" ? ghosttyArgs : [], dir);
  }

  const xdg = linuxExecutable("xdg-terminal-exec");
  if (xdg) {
    // The launcher can be installed before a compatible desktop entry is available.
    const configured = await runLauncher(xdg, ["--print-id"], dir).then(
      () => true,
      () => false,
    );
    if (configured) return launchDetached(xdg, [`--dir=${dir}`], dir);
  }

  const terminals: [name: string, args: string[]][] = [
    ["x-terminal-emulator", []],
    ["ptyxis", ["--new-window", workingDirectory]],
    ["gnome-terminal", [workingDirectory]],
    ["kgx", [workingDirectory]],
    ["konsole", ["--workdir", dir]],
    ["xfce4-terminal", [workingDirectory]],
    ["ghostty", ghosttyArgs],
    ["warp-terminal", []],
    ["kitty", ["--directory", dir]],
    ["alacritty", ["--working-directory", dir]],
    ["xterm", []],
  ];
  for (const [name, args] of terminals) {
    const executable = linuxExecutable(name);
    if (executable) return launchDetached(executable, args, dir);
  }
  throw new Error("Could not find a Linux terminal. Install a terminal emulator or configure xdg-terminal-exec.");
}

/** Open a worktree in the server's file manager. */
export async function openFileManager(dir: string): Promise<void> {
  if (process.platform === "darwin") return runLauncher("open", [dir]);
  if (process.platform === "win32") {
    return launchDetached(win32.join(process.env.SystemRoot ?? "C:\\Windows", "explorer.exe"), [dir], dir);
  }
  const launcher = linuxExecutable("xdg-open");
  if (!launcher) throw new Error("Could not find xdg-open. Install it to open the file manager.");
  return runLauncher(launcher, [dir]);
}

/** Open a worktree in the chosen editor or terminal on the server's machine. */
export async function openIn(dir: string, app: EditorId | TerminalId): Promise<void> {
  if (process.platform === "darwin") return runLauncher("open", ["-a", MAC_APP[app], dir]);
  if (Object.hasOwn(EDITORS, app)) return launchDetached(editorCommand(app as EditorId), [dir], dir);
  if (process.platform === "linux") return openLinuxTerminal(dir, app as TerminalId);
  if (process.platform !== "win32") return launchDetached("x-terminal-emulator", [], dir);
  if (app === "warp") {
    return launchDetached(windowsApp(app), [`warp://action/new_tab?path=${encodeURIComponent(dir)}`], dir);
  }
  return openWindowsTerminal(dir);
}

/** Open a file at a line in an editor; editors take this as an address on macOS. */
export function editorUrl(app: EditorId, file: string, line: number): string {
  if (app === "pycharm") return `pycharm://open?file=${encodeURIComponent(file)}&line=${line}`;
  const scheme = app === "vscode" ? "vscode" : app;
  // "?" and "#" would end the path early
  return `${scheme}://file${encodeURI(file).replaceAll("?", "%3F").replaceAll("#", "%23")}:${line}`;
}

/** The arguments that open a file at a line on Linux and Windows. */
function editorArgs(app: EditorId, file: string, line: number): string[] {
  if (app === "pycharm") return ["--line", String(line), file];
  if (app === "zed") return [`${file}:${line}`];
  return ["--goto", `${file}:${line}`];
}

/** Files opened along with a worktree at most, so a large conflict does not open a tab per file. */
export const MAX_OPEN_FILES = 20;

/** The line of the first conflict marker in a file, or 1 when it has none or cannot be read. */
async function conflictLine(file: string): Promise<number> {
  try {
    const lines = (await readFile(file, "utf8")).split("\n");
    const index = lines.findIndex((line) => line.startsWith("<<<<<<<"));
    return index === -1 ? 1 : index + 1;
  } catch {
    return 1;
  }
}

/**
 * Open a worktree in an editor along with some of its files, each at its first conflict marker.
 * Files outside the worktree or missing from it are skipped, and only the first MAX_OPEN_FILES open.
 */
export async function openWithFiles(dir: string, files: string[], app: EditorId): Promise<void> {
  await openIn(dir, app);
  const inside = files.filter((file) => {
    const relative = path.relative(dir, path.resolve(dir, file));
    return relative && !relative.startsWith("..") && !path.isAbsolute(relative) && existsSync(path.join(dir, relative));
  });
  for (const file of inside.slice(0, MAX_OPEN_FILES)) {
    await openAtLine(dir, file, await conflictLine(path.resolve(dir, file)), app);
  }
}

/** Open a file of a worktree at a line in one of the known editors. The file must be inside the worktree. */
export async function openAtLine(dir: string, file: string, line: number, app: EditorId): Promise<void> {
  const full = path.resolve(dir, file);
  const relative = path.relative(dir, full);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Not inside the worktree: ${file}`);
  }
  if (process.platform === "darwin") return runLauncher("open", [editorUrl(app, full, line)]);
  return launchDetached(editorCommand(app), editorArgs(app, full, line), dir);
}

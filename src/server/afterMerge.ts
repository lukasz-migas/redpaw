/**
 * After a merge made from redpaw, in the local clones of the repo: bring the branch that was merged
 * into up to date ("Pull the base branch after merging", on by default) and remove the merged
 * branch and its worktree ("Remove the merged local branch", off by default). It runs after the
 * merge has been answered, as an action of its own in the history, so a slow fetch never holds the
 * merge up.
 */

import type { LocalRepo } from "../shared/types.ts";
import type { Board } from "./board.ts";
import { git } from "./git.ts";
import { fetchRepo, pruneBranch, pull, pullBranch } from "./gitActions.ts";
import { type ActionHistory, Refusal } from "./history.ts";
import { type MergedPullBranches, readPullBranches } from "./pulls.ts";
import { withWorktree } from "./worktreeWrites.ts";

/** Why something failed, in a line. */
const reason = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "";

/** The local clones of `slug`, whichever way the board spells it. */
function clonesOf(board: Board, slug: string): LocalRepo[] {
  const key = slug.toLowerCase();
  return board.snapshot.local.filter((candidate) => candidate.slug?.toLowerCase() === key);
}

/** The result of one step: what to say, and the clones it changed. */
interface Step {
  note: string | null;
  touched: string[];
}

/** What a worktree is on and whether tracked files changed, read now rather than from the board's scan. */
async function liveState(worktree: string): Promise<{ branch: string | null; dirty: boolean }> {
  const branch = (await git(worktree, ["symbolic-ref", "-q", "--short", "HEAD"]).catch(() => "")).trim() || null;
  const status = await git(worktree, ["status", "--porcelain", "--untracked-files=no"]);
  return { branch, dirty: status.trim() !== "" };
}

/**
 * Fast-forward `base`, the branch that was merged into, in every local clone of `slug`. A branch no
 * worktree has is moved to its upstream; one checked out in a worktree is pulled only when, checked
 * again now, it still is on that branch and has no changes to tracked files. Where nothing can be
 * pulled, or a pull fails, the clone is only fetched, so its "behind" counts are right. Never
 * throws, as the merge has already happened.
 */
export async function pullBaseAfterMerge(board: Board, slug: string, base: string | null): Promise<Step | null> {
  if (!board.config.pullDefaultAfterMerge) return null;
  const branch = base ?? board.snapshot.remote[slug.toLowerCase()]?.defaultBranch ?? null;
  const notes: string[] = [];
  const touched: string[] = [];
  for (const repo of clonesOf(board, slug)) {
    if (!repo.origin || repo.error) continue;
    const name = branch ?? repo.idleDefault?.name ?? null;
    const checkedOut = name ? repo.worktrees.find((worktree) => worktree.branch === name) : undefined;
    try {
      if (!name) {
        await fetchRepo(repo.path);
      } else if (checkedOut?.error) {
        await fetchRepo(repo.path);
      } else if (checkedOut) {
        await withWorktree(checkedOut.path, async () => {
          const now = await liveState(checkedOut.path);
          if (now.branch !== name || now.dirty || checkedOut.conflicted > 0 || !checkedOut.upstream) {
            await fetchRepo(repo.path);
            if (now.branch === name && now.dirty) notes.push(`${name} has changes, fetched but not pulled`);
          } else {
            await pull(checkedOut.path);
            notes.push(`pulled ${name}`);
          }
        });
      } else if (await hasBranch(repo.path, name)) {
        try {
          await pullBranch(repo.path, name);
          notes.push(`pulled ${name}`);
        } catch (error) {
          await fetchRepo(repo.path).catch(() => undefined);
          notes.push(`could not pull ${name}: ${reason(error)}`);
        }
      } else {
        await fetchRepo(repo.path);
      }
      touched.push(repo.path);
    } catch (error) {
      notes.push(`could not pull ${name ?? "the base branch"}: ${reason(error)}`);
      if (!(error instanceof Refusal)) touched.push(repo.path);
    }
  }
  return { note: notes.length > 0 ? notes.join("; ") : null, touched };
}

/** Whether a clone has a local branch of that name. */
const hasBranch = (clone: string, branch: string): Promise<boolean> =>
  git(clone, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`]).then(
    () => true,
    () => false,
  );

/**
 * Remove, in every local clone of `slug`, the pull request's own branch (by name, and only while
 * its tip is exactly `headSha`, the head that was merged, so nothing committed since is lost) and
 * the linked worktree it is checked out in (ADR 0018's `pruneBranch`). Another branch that happens
 * to be at the same commit is left alone, as is a branch of a fork and the branch merged into.
 * Kept, with the reason: a branch checked out in the main clone, and one whose worktree has
 * changes. Never throws.
 */
export async function pruneAfterMerge(
  board: Board,
  slug: string,
  headSha: string,
  pullBranches: MergedPullBranches | null,
): Promise<Step | null> {
  if (!board.config.pruneAfterMerge) return null;
  if (!pullBranches || pullBranches.crossRepository) return { note: null, touched: [] };
  const { headRef: branch, baseRef } = pullBranches;
  const defaultBranch = board.snapshot.remote[slug.toLowerCase()]?.defaultBranch ?? null;
  if (branch === baseRef || branch === defaultBranch) return { note: null, touched: [] };
  const notes: string[] = [];
  const touched: string[] = [];
  for (const repo of clonesOf(board, slug)) {
    if (!repo.origin || repo.error) continue;
    const tip = (await git(repo.path, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`]).catch(() => "")).trim();
    if (tip !== headSha) continue;
    const worktree = repo.worktrees.find((candidate) => candidate.branch === branch) ?? null;
    try {
      if (worktree?.error) {
        notes.push(`kept the local branch ${branch}: its worktree could not be read`);
      } else if (worktree?.isMain) {
        notes.push(`kept the local branch ${branch}: it is checked out in the main clone`);
      } else if (worktree && (worktree.changed > 0 || worktree.untracked > 0 || worktree.conflicted > 0)) {
        notes.push(`kept the local branch ${branch}: its worktree has changes`);
      } else {
        const prune = () => pruneBranch(repo.path, branch, headSha, worktree?.path ?? null);
        await (worktree ? withWorktree(worktree.path, prune) : prune());
        notes.push(`removed the local branch ${branch}${worktree ? " and its worktree" : ""}`);
        touched.push(repo.path);
      }
    } catch (error) {
      notes.push(`kept the local branch ${branch}: ${reason(error)}`);
    }
  }
  return { note: notes.length > 0 ? notes.join("; ") : null, touched };
}

/**
 * Everything the settings ask for after a merge of `slug` at `headSha`, then one refresh of the
 * clones it changed. Returns the note for the action's summary, or null.
 */
export async function afterMerge(
  board: Board,
  slug: string,
  headSha: string,
  pullBranches: MergedPullBranches | null,
): Promise<string | null> {
  const pulled = await pullBaseAfterMerge(board, slug, pullBranches?.baseRef ?? null);
  const pruned = await pruneAfterMerge(board, slug, headSha, pullBranches);
  const touched = [...new Set([...(pulled?.touched ?? []), ...(pruned?.touched ?? [])])];
  // a removed worktree changes the layout; a pull only the clone's branches
  if (touched.length > 0) {
    await board.refreshLocal(touched, pruned?.touched.length ? "layout" : "clone").catch(() => undefined);
  }
  return [pulled?.note, pruned?.note].filter(Boolean).join("; ") || null;
}

/**
 * Start `afterMerge` without waiting for it, recorded in the action history as its own entry. Does
 * nothing when both settings are off or the repo has no local clone. The merge never depends on it.
 */
export function afterMergeInBackground(
  board: Board,
  history: ActionHistory,
  target: { slug: string; number: number; headSha: string },
  device: string | null = null,
): void {
  if (!board.config.pullDefaultAfterMerge && !board.config.pruneAfterMerge) return;
  if (clonesOf(board, target.slug).length === 0) return;
  const { slug, number, headSha } = target;
  void history
    .record(
      {
        type: "git.pull",
        summary: `After merging #${number}`,
        repo: slug,
        target: `#${number}`,
        link: { page: "pull", slug, number },
        device,
      },
      async (known) => {
        const note = await afterMerge(board, slug, headSha, await readPullBranches(slug, number));
        known.summary = `After merging #${number}: ${note ?? "local clones are up to date"}`;
      },
    )
    .catch(() => undefined);
}

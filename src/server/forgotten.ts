/**
 * Work that is easy to forget, across every clone: branches with commits on no remote, stashes,
 * uncommitted changes nobody touched for a while, and branches already merged. Read only.
 */

import { lstat } from "node:fs/promises";
import path from "node:path";
import type { ForgottenKind, ForgottenRepo, LocalRepo } from "../shared/types.ts";
import { git } from "./git.ts";
import { listChanges } from "./gitActions.ts";

/** Branches and changed files looked at, at most, per clone. */
const MAX_BRANCHES = 200;
const MAX_FILES = 500;
const DAY_MS = 86_400_000;

async function unpushedBranches(repo: LocalRepo, checkedOut: Set<string>): Promise<ForgottenRepo["unpushed"]> {
  if (!repo.origin) return [];
  const refs = await git(repo.path, [
    "for-each-ref",
    `--count=${MAX_BRANCHES}`,
    "--format=%(refname:short)%00%(committerdate:iso-strict)%00%(subject)",
    "refs/heads",
  ]);
  const branches = await Promise.all(
    refs
      .split("\n")
      .filter(Boolean)
      .map(async (line) => {
        const [branch = "", date = "", subject = ""] = line.split("\0");
        const count = await git(repo.path, ["rev-list", "--count", `refs/heads/${branch}`, "--not", "--remotes"]);
        return { branch, ahead: Number(count.trim()) || 0, date, subject, checkedOut: checkedOut.has(branch) };
      }),
  );
  return branches.filter((branch) => branch.ahead > 0);
}

async function stashes(repo: LocalRepo): Promise<ForgottenRepo["stashes"]> {
  const out = await git(repo.path, ["stash", "list", "--format=%gd%x00%cI%x00%gs"]).catch(() => "");
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [name = "", date = "", message = ""] = line.split("\0");
      return { name, date, message };
    });
}

/** The newest modification time among a worktree's changed files, or null when none is on disk. */
async function newestChange(dir: string): Promise<{ at: number; files: number } | null> {
  const changes = (await listChanges(dir)).slice(0, MAX_FILES);
  const times = await Promise.all(
    changes.map((change) =>
      lstat(path.join(dir, change.path)).then(
        (stat) => stat.mtimeMs,
        () => null, // deleted
      ),
    ),
  );
  const known = times.filter((time): time is number => time !== null);
  return known.length > 0 ? { at: Math.max(...known), files: changes.length } : null;
}

async function staleWorktrees(repo: LocalRepo, days: number, now: number): Promise<ForgottenRepo["stale"]> {
  const dirty = repo.worktrees.filter(
    (worktree) => !worktree.error && worktree.changed + worktree.untracked + worktree.conflicted > 0,
  );
  const found = await Promise.all(
    dirty.map(async (worktree) => {
      const newest = await newestChange(worktree.path).catch(() => null);
      if (!newest || now - newest.at < days * DAY_MS) return null;
      return {
        path: worktree.path,
        branch: worktree.branch,
        changedAt: new Date(newest.at).toISOString(),
        files: newest.files,
      };
    }),
  );
  return found.filter((entry) => entry !== null);
}

async function mergedBranches(repo: LocalRepo, checkedOut: Set<string>): Promise<string[]> {
  const head = (
    await git(repo.path, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]).catch(() => "")
  ).trim();
  if (!head) return [];
  const defaultBranch = head.slice(head.indexOf("/") + 1);
  const out = await git(repo.path, ["for-each-ref", "--merged", head, "--format=%(refname:short)", "refs/heads"]);
  return out.split("\n").filter((branch) => branch && branch !== defaultBranch && !checkedOut.has(branch));
}

/** The forgotten work of one clone, of the kinds asked for; null when there is none. */
export async function forgottenWork(
  repo: LocalRepo,
  days: number,
  kinds: ReadonlySet<ForgottenKind>,
  now = Date.now(),
): Promise<ForgottenRepo | null> {
  const checkedOut = new Set(repo.worktrees.flatMap((worktree) => (worktree.branch ? [worktree.branch] : [])));
  const [unpushed, stashed, stale, merged] = await Promise.all([
    kinds.has("unpushed") ? unpushedBranches(repo, checkedOut) : [],
    kinds.has("stashes") ? stashes(repo) : [],
    kinds.has("stale") ? staleWorktrees(repo, days, now) : [],
    kinds.has("merged") ? mergedBranches(repo, checkedOut) : [],
  ]);
  if (unpushed.length + stashed.length + stale.length + merged.length === 0) return null;
  return { path: repo.path, name: repo.name, slug: repo.slug, unpushed, stashes: stashed, stale, merged };
}

/**
 * Finished work, for the prune dialog (ADR 0018): local branches whose tip is in origin's default
 * branch, or was the head of a pull request merged into it, with the linked worktree each one is
 * checked out in. Read only; the removal is `pruneBranch` in gitActions.ts.
 */

import type { LocalRepo, PruneCandidate } from "../shared/types.ts";
import { git } from "./git.ts";

/** Branches looked at, at most, per clone. */
const MAX_BRANCHES = 200;
const DAY_MS = 86_400_000;

/** What GitHub is asked about one repo, when it is on the board. */
export interface GitHubLookups {
  /** Merged pull requests into `base` by head commit, as `mergedPullHeads` in github.ts answers. */
  pullHeads: (shas: string[], base: string) => Promise<Record<string, number>>;
  /** Names of the repo's branches on GitHub now. */
  branches: () => Promise<string[]>;
}

/** The default branch of a clone's origin: the one GitHub names when known, otherwise origin/HEAD. */
export async function defaultBranch(repo: LocalRepo, known: string | null): Promise<string | null> {
  if (known) return known;
  const head = (
    await git(repo.path, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]).catch(() => "")
  ).trim();
  return head ? head.slice(head.indexOf("/") + 1) : null;
}

/**
 * Whether a branch has moved since it was made, from its reflog: "no" when the reflog has only
 * the tip, "unknown" when there is no reflog (expired, or turned off).
 */
async function hasMoved(clone: string, branch: string, tip: string): Promise<"yes" | "no" | "unknown"> {
  const log = await git(clone, ["reflog", "show", "--format=%H", `refs/heads/${branch}`]).catch(() => "");
  const entries = log.split("\n").filter(Boolean);
  if (entries.length === 0) return "unknown";
  return entries.some((sha) => sha !== tip) ? "yes" : "no";
}

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The finished branches of one clone. `knownBase` is the default branch from the board's GitHub
 * data, if any; `github` is asked about the branches git cannot see as merged, and which branches
 * still exist, when the clone is on GitHub. A failure there leaves those branches out (`unchecked`
 * says why), or falls back to the remote-tracking branches, and is reported as a warning.
 *
 * A branch whose tip is in the default branch but has not moved since it was made has no work of
 * its own (an issue branch just started is "merged" too) and is left out. A branch that may still
 * be in use is listed with a `doubt`: its tip is a commit of the default branch's own history, as
 * for a branch never worked on or an old `master`, or the branch it tracks still exists, as for
 * `develop`.
 */
export async function pruneCandidates(
  repo: LocalRepo,
  knownBase: string | null,
  github: GitHubLookups | null,
): Promise<{ candidates: PruneCandidate[]; warnings: string[]; unchecked: string | null }> {
  const none = { candidates: [], warnings: [], unchecked: null };
  if (!repo.origin || repo.error) return none;
  const base = await defaultBranch(repo, knownBase);
  if (!base) return none;
  const baseRef = `refs/remotes/origin/${base}`;
  const known = await git(repo.path, ["rev-parse", "--verify", "-q", baseRef]).then(
    () => true,
    () => false,
  );
  if (!known) return none;

  const [refs, merged] = await Promise.all([
    git(repo.path, [
      "for-each-ref",
      `--count=${MAX_BRANCHES}`,
      "--format=%(refname:lstrip=2)%00%(objectname)%00%(committerdate:iso-strict)%00%(upstream)%00%(upstream:track)",
      "refs/heads",
    ]),
    git(repo.path, ["for-each-ref", "--merged", baseRef, "--format=%(refname:lstrip=2)", "refs/heads"]),
  ]);
  const inBase = new Set(merged.split("\n").filter(Boolean));
  const main = repo.worktrees.find((worktree) => worktree.isMain);
  const linked = new Map(
    repo.worktrees.flatMap((worktree) => (!worktree.isMain && worktree.branch ? [[worktree.branch, worktree]] : [])),
  );
  const branches = refs
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [branch = "", sha = "", date = "", upstream = "", track = ""] = line.split("\0");
      return { branch, sha, date, upstream, gone: track === "[gone]" };
    })
    // the main clone cannot be removed, and a worktree that cannot be read cannot be checked
    .filter(({ branch }) => branch !== base && branch !== main?.branch && !linked.get(branch)?.error);

  const warnings: string[] = [];
  // why the branches git cannot see as merged were not checked, when they were not
  let unchecked: string | null = null;
  let heads: Record<string, number> = {};
  const unseen = branches.filter(({ branch }) => !inBase.has(branch));
  if (github && unseen.length > 0) {
    try {
      heads = await github.pullHeads(
        unseen.map(({ sha }) => sha),
        base,
      );
    } catch (error) {
      unchecked = `${repo.name}: merged pull requests could not be checked on GitHub (${reasonOf(error)})`;
      warnings.push(unchecked);
    }
  }

  const finished = (
    await Promise.all(
      branches.map(async (entry) => {
        const pull = inBase.has(entry.branch) ? null : (heads[entry.sha] ?? null);
        if (!inBase.has(entry.branch) && pull === null) return null;
        // a branch made at a merged pull request's head (`gh pr checkout`) has not moved, and is finished
        if (pull === null && (await hasMoved(repo.path, entry.branch, entry.sha)) === "no") return null;
        return { ...entry, pull };
      }),
    )
  ).filter((entry) => entry !== null);
  if (finished.length === 0) return { candidates: [], warnings, unchecked };

  // the default branch's own commits since the oldest finished tip, newest first
  const oldest = Math.min(...finished.map(({ date }) => new Date(date).getTime() || 0));
  const since = new Date(oldest - DAY_MS).toISOString();
  const ownHistory = new Set(
    (await git(repo.path, ["rev-list", "--first-parent", `--since=${since}`, baseRef])).split("\n").filter(Boolean),
  );

  // which branches origin has now: GitHub's answer when it can be asked, the fetched ones otherwise
  let onGitHub: Set<string> | null = null;
  if (github && finished.some(({ upstream }) => upstream.startsWith("refs/remotes/origin/"))) {
    try {
      onGitHub = new Set(await github.branches());
    } catch (error) {
      warnings.push(`${repo.name}: branches on GitHub could not be read (${reasonOf(error)})`);
    }
  }
  const upstreamExists = (upstream: string, gone: boolean): boolean => {
    if (!upstream || gone) return false;
    const prefix = "refs/remotes/origin/";
    if (onGitHub && upstream.startsWith(prefix)) return onGitHub.has(upstream.slice(prefix.length));
    return true;
  };

  const candidates = finished.map(({ branch, sha, date, upstream, gone, pull }): PruneCandidate => {
    const worktree = linked.get(branch);
    const upstreamName = upstream.replace(/^refs\/remotes\//, "");
    const doubt = ownHistory.has(sha)
      ? `Its tip is a commit of ${base} itself, so it may never have had work of its own`
      : upstreamExists(upstream, gone)
        ? `${upstreamName} still exists, so it may still be in use`
        : null;
    return {
      clone: repo.path,
      repo: repo.name,
      branch,
      sha,
      worktree: worktree?.path ?? null,
      base,
      pull,
      date,
      changes: worktree ? worktree.changed + worktree.untracked + worktree.conflicted : 0,
      doubt,
    };
  });
  return { candidates, warnings, unchecked };
}

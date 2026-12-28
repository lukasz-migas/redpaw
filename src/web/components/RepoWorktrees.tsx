/**
 * The worktrees tab of the repo page: every worktree of the repo's clones, which can be filtered by
 * branch or folder, sorted by local changes or by their newest commit, and narrowed to those with
 * something going on.
 */

import { useMutation } from "@tanstack/react-query";
import { ArrowDown, GitBranch, GitCommit, Search } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import { canCommit, canOpenPull, clonePaths, commitManyLabel, hasLocalWork } from "../../shared/board.ts";
import {
  type BranchStats,
  DEFAULT_FAR_BEHIND,
  DEFAULT_STALE_DAYS,
  type IdleDefaultBranch,
  type LocalRepo,
  type PruneCandidate,
  type RemoteRepo,
  type WorktreeState,
} from "../../shared/types.ts";
import { post, useBranchStatsOf, useCollisions, useConfig, useFinished, useHasCommits, useSnapshot } from "../api.ts";
import { navigate, openOverlay, type RepoParams, repoHref } from "../route.ts";
import { tracked } from "../toast.ts";
import { overlapsOf } from "./Overlaps.tsx";
import { WorkChips } from "./status.tsx";
import type { WorktreeOperation } from "./WorktreeChanges.tsx";
import { WorktreeRow } from "./WorktreeRow.tsx";

export type WorktreeSort = "board" | "changes" | "recent";

const SORT_OPTIONS: { value: WorktreeSort; label: string }[] = [
  { value: "board", label: "Folder" },
  { value: "changes", label: "Changes first" },
  { value: "recent", label: "Recent" },
];

/** A worktree with nothing to commit, push or pull, as the row's "clean" says. */
export function isClean(worktree: WorktreeState): boolean {
  return !worktree.error && !hasLocalWork(worktree) && worktree.behind === 0;
}

/** Whether the branch or folder of a worktree holds `text`, in any case. */
export function matchesWorktree(worktree: WorktreeState, text: string): boolean {
  const needle = text.trim().toLowerCase();
  if (!needle) return true;
  return [worktree.branch ?? "", worktree.head ?? "", worktree.path].some((value) =>
    value.toLowerCase().includes(needle),
  );
}

/** How urgent a worktree's local state is: conflicts, then uncommitted files, unpushed and unpulled commits. */
function urgency(worktree: WorktreeState): number {
  if (worktree.conflicted > 0) return 0;
  if (worktree.changed + worktree.untracked > 0) return 1;
  if (worktree.ahead > 0) return 2;
  if (worktree.behind > 0) return 3;
  return 4;
}

/**
 * The worktrees in the order asked for: as the board lists them, most urgent local state first, or
 * newest commit first (those not read yet last). Ties keep the board's order.
 */
export function sortWorktrees(
  worktrees: WorktreeState[],
  sort: WorktreeSort,
  stats: Map<string, BranchStats>,
): WorktreeState[] {
  if (sort === "board") return worktrees;
  const newest = (worktree: WorktreeState) => {
    const date = stats.get(worktree.path)?.last?.date;
    return date ? new Date(date).getTime() : Number.NEGATIVE_INFINITY;
  };
  return [...worktrees].sort((a, b) => (sort === "changes" ? urgency(a) - urgency(b) : newest(b) - newest(a)));
}

export function RepoWorktrees({
  repoKey,
  local,
  onGitHub,
  params,
  now,
  onPrune,
  onCommitMany,
}: {
  repoKey: string;
  local: LocalRepo;
  /** The repo on GitHub, when the board has its data. */
  onGitHub: RemoteRepo | null;
  params: RepoParams;
  now: number;
  /** Open the prune dialog. */
  onPrune: () => void;
  /** Open the dialog that commits in several worktrees of this repo at once. */
  onCommitMany?: () => void;
}) {
  const [operations, setOperations] = useState(() => new Map<string, WorktreeOperation>());
  // in the address, so back, reload and the new pull request dialog keep them
  const filter = params.filter ?? "";
  const sort = SORT_OPTIONS.find((option) => option.value === params.sort)?.value ?? "board";
  const hideClean = params.hideClean === "1";
  const setParams = (change: RepoParams) => navigate(repoHref(repoKey, { ...params, ...change }), true);
  const setFilter = (value: string) => setParams({ filter: value });
  const setSort = (value: WorktreeSort) => setParams({ sort: value === "board" ? undefined : value });
  const config = useConfig();
  const collisions = useCollisions();
  const stats = useBranchStatsOf(local.worktrees);
  const finished = useFinished(clonePaths(local), Boolean(local.origin)).data;
  const finishedAt = new Map<string, PruneCandidate>(
    (finished?.candidates ?? []).flatMap((candidate) => (candidate.worktree ? [[candidate.worktree, candidate]] : [])),
  );

  const matching = local.worktrees.filter((worktree) => matchesWorktree(worktree, filter));
  const idle = useIdleDefaults(local, onGitHub);
  const matchingIdle = idle.filter((row) => row.branch.name.toLowerCase().includes(filter.trim().toLowerCase()));
  const shownIdle = hideClean ? matchingIdle.filter((row) => !idleClean(row)) : matchingIdle;
  const canHide = (worktree: WorktreeState) => !operations.has(worktree.path) && isClean(worktree);
  const cleanCount = matching.filter(canHide).length + matchingIdle.filter(idleClean).length;
  const dirty = local.worktrees.filter(canCommit).length;
  const shown = sortWorktrees(hideClean ? matching.filter((worktree) => !canHide(worktree)) : matching, sort, stats);
  const commitsOf = (worktree: WorktreeState, branchOnly: boolean) =>
    repoHref(repoKey, {
      tab: "commits",
      worktree: worktree.path === local.path ? undefined : worktree.path,
      branchOnly: branchOnly ? "1" : undefined,
    });

  return (
    <div className="space-y-2">
      {local.worktrees.length > 1 && (
        <div className="@container/toolbar">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            {/* not the board's FilterBox: its shortcut works on the board only */}
            <div className="relative w-full sm:w-auto sm:max-w-64 sm:min-w-40 sm:flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && filter) {
                    event.stopPropagation();
                    setFilter("");
                  }
                }}
                placeholder="Filter by branch or folder"
                aria-label="Filter worktrees"
                className="pl-8 pointer-coarse:h-11"
              />
            </div>
            <Segmented label="Sort worktrees" value={sort} options={SORT_OPTIONS} onChange={setSort} />
            <Button
              type="button"
              size="control"
              variant="toggle"
              aria-pressed={hideClean}
              title="Hide worktrees with nothing to commit, push or pull"
              onClick={() => setParams({ hideClean: hideClean ? undefined : "1" })}
            >
              Hide clean{cleanCount > 0 && ` (${cleanCount})`}
            </Button>
            {onCommitMany && dirty > 0 && (
              <Button
                type="button"
                size="control"
                variant="outline"
                className="sm:ml-auto"
                title="Commit in several worktrees: choose the files of each worktree, write the messages (with AI if it is on), then commit and push them all"
                onClick={onCommitMany}
              >
                <GitCommit /> <span className="@max-[54rem]/toolbar:sr-only">{commitManyLabel(1, dirty)}</span>
              </Button>
            )}
          </div>
        </div>
      )}
      {shown.length === 0 && shownIdle.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {matching.length === 0 ? "No worktree matches the filter." : "Every worktree here is clean."}
        </p>
      ) : (
        <ul className="divide-y rounded-lg border">
          {shownIdle.map((row) => (
            <IdleDefaultRow key={`idle:${row.clone.path}`} {...row} otherClone={row.clone !== local} />
          ))}
          {shown.map((worktree) => {
            const pull =
              onGitHub && worktree.branch && worktree.branch !== onGitHub.defaultBranch
                ? onGitHub.pulls.find((candidate) => candidate.headRef === worktree.branch)
                : undefined;
            const pullable = canOpenPull(local, worktree, onGitHub);
            return (
              <WorktreeRow
                key={worktree.path}
                repo={local}
                worktree={worktree}
                operation={operations.get(worktree.path)}
                onOperation={(operation, expected) =>
                  setOperations((previous) => {
                    if (expected && previous.get(worktree.path) !== expected) return previous;
                    const next = new Map(previous);
                    if (operation) next.set(worktree.path, operation);
                    else next.delete(worktree.path);
                    return next;
                  })
                }
                stats={stats.get(worktree.path)}
                overlaps={overlapsOf(collisions, (side) => side.worktrees.includes(worktree.path))}
                pull={onGitHub && pull ? { slug: onGitHub.slug, pull } : undefined}
                finished={finishedAt.get(worktree.path)}
                farBehind={config?.worktreeFarBehind ?? DEFAULT_FAR_BEHIND}
                staleDays={config?.worktreeStaleDays ?? DEFAULT_STALE_DAYS}
                now={now}
                commitsHref={commitsOf(worktree, false)}
                branchCommitsHref={commitsOf(worktree, true)}
                onCreatePull={
                  pullable ? () => openOverlay(repoHref(repoKey, { ...params, newPull: worktree.path })) : undefined
                }
                pullBase={(pullable && onGitHub?.defaultBranch) || undefined}
                onPrune={onPrune}
              />
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** A clone's default branch that no worktree has checked out, with GitHub's tip when it was not fetched yet. */
interface IdleRow {
  clone: LocalRepo;
  branch: IdleDefaultBranch;
  /** GitHub's commit of the branch when the clone does not have it; null otherwise or not known yet. */
  unfetched: string | null;
}

/** Nothing to pull or push and nothing new on GitHub, as a clean worktree. */
function idleClean(row: IdleRow): boolean {
  return row.branch.ahead === 0 && row.branch.behind === 0 && !row.unfetched;
}

/**
 * The idle default branches of every clone of the row: `local` first, then the other clones of
 * the same repo as the board read them. GitHub's tip of the branch is news only when origin's copy
 * here is elsewhere and the clone does not have that commit; a GitHub poll behind a fetch is not.
 */
function useIdleDefaults(local: LocalRepo, onGitHub: RemoteRepo | null): IdleRow[] {
  const { snapshot } = useSnapshot();
  const others = new Set(local.worktrees.flatMap((worktree) => worktree.clone ?? []));
  const clones = [local, ...(snapshot?.local ?? []).filter((clone) => others.has(clone.path))];
  const idle = clones.flatMap((clone) => (clone.idleDefault ? [{ clone, branch: clone.idleDefault }] : []));
  const checks = idle.map(({ clone, branch }) => {
    const github = onGitHub?.defaultBranch === branch.name ? onGitHub.defaultBranchSha : null;
    const differs = github !== null && branch.upstreamOid !== null && github !== branch.upstreamOid;
    return { path: clone.path, sha: differs ? github : null, stamp: branch.upstreamOid ?? "" };
  });
  const known = useHasCommits(checks);
  return idle.map((row, index) => {
    const sha = checks[index]?.sha ?? null;
    return { ...row, unfetched: sha && known.get(row.clone.path) === false ? sha : null };
  });
}

/**
 * The default branch while no worktree of its clone has it checked out: how it compares with its
 * upstream and with GitHub, a fast-forward pull that moves it without checking it out, and a
 * switch of the main clone to it.
 */
function IdleDefaultRow({
  clone: repo,
  branch,
  unfetched,
  otherClone,
}: IdleRow & {
  /** It belongs to another clone of the repo than the row's own. */
  otherClone: boolean;
}) {
  const name = `${branch.name} in ${repo.name}`;
  const action = useMutation({
    mutationFn: (kind: "pull" | "switch") =>
      kind === "pull"
        ? tracked(() => post("/api/git/pull-default", { path: repo.path }), `Pulling ${name}`, `Pulled ${name}`)
        : tracked(
            () => post("/api/git/switch", { path: repo.path, branch: branch.name }),
            `Switching ${repo.name} to ${branch.name}`,
            `Switched ${repo.name} to ${branch.name}`,
          ),
  });
  const running = (kind: "pull" | "switch") => action.isPending && action.variables === kind;
  const main = repo.worktrees.find((worktree) => worktree.isMain && !worktree.clone);
  // tracked changes would come along to the default branch, which is rarely meant here
  const mainDirty = main ? main.changed + main.conflicted > 0 : false;
  return (
    <li className="space-y-2 px-3 py-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-mono text-sm">{branch.name}</span>
        <Badge variant="outline" title={`No worktree has ${branch.name} checked out`}>
          default branch, not checked out
        </Badge>
        {otherClone && (
          <Badge variant="outline" title={`Part of the clone in ${repo.path}`}>
            other clone
          </Badge>
        )}
        <span className="ml-auto flex items-center gap-1">
          <WorkChips changed={0} untracked={0} ahead={branch.ahead} behind={branch.behind} />
          {branch.ahead === 0 && branch.behind === 0 && !unfetched && (
            <span className="text-xs text-muted-foreground">up to date</span>
          )}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
        <span>{branch.upstream ? `tracks ${branch.upstream}` : "no upstream branch"}</span>
        <span className="font-mono">{branch.head}</span>
        {unfetched && (
          <span className="text-warn" title={`GitHub has ${branch.name} at ${unfetched}`}>
            GitHub is at {unfetched.slice(0, 7)}, not fetched yet
          </span>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {branch.upstream &&
          (branch.behind > 0 || unfetched) &&
          (branch.ahead > 0 ? (
            <span className="text-xs text-muted-foreground">
              {branch.name} has {branch.ahead} commit{branch.ahead === 1 ? "" : "s"} not on {branch.upstream}, so it
              cannot be fast-forwarded
            </span>
          ) : (
            <Button
              variant="outline"
              size="xs"
              disabled={action.isPending || Boolean(repo.error)}
              title={`Fetch ${branch.upstream} and fast-forward ${branch.name} to it, without checking it out`}
              onClick={() => action.mutate("pull")}
            >
              <ArrowDown /> {running("pull") ? "Pulling" : "Pull"}
            </Button>
          ))}
        {main &&
          (mainDirty ? (
            <span className="text-xs text-muted-foreground">
              Commit the changes on {main.branch ?? "the detached HEAD"} to switch the main clone to {branch.name}
            </span>
          ) : (
            <Button
              variant="ghost"
              size="xs"
              disabled={action.isPending || Boolean(repo.error || main.error)}
              title={`Switch the main clone from ${main.branch ?? "a detached HEAD"} to ${branch.name}`}
              onClick={() => action.mutate("switch")}
            >
              <GitBranch /> {running("switch") ? "Switching" : "Switch main clone"}
            </Button>
          ))}
      </div>
    </li>
  );
}

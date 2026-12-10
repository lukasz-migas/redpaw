/**
 * The worktrees tab of the repo page: every worktree of the repo's clones, which can be filtered by
 * branch or folder, sorted by local changes or by their newest commit, and narrowed to those with
 * something going on.
 */

import { useMutation } from "@tanstack/react-query";
import { ArrowDown, GitBranch, Search } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import { canOpenPull, clonePaths, hasLocalWork } from "../../shared/board.ts";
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
import { post, useBranchStatsOf, useConfig, useFinished } from "../api.ts";
import { navigate, openOverlay, type RepoParams, repoHref } from "../route.ts";
import { tracked } from "../toast.ts";
import { WorkChips } from "./status.tsx";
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
}: {
  repoKey: string;
  local: LocalRepo;
  /** The repo on GitHub, when the board has its data. */
  onGitHub: RemoteRepo | null;
  params: RepoParams;
  now: number;
  /** Open the prune dialog. */
  onPrune: () => void;
}) {
  // in the address, so back, reload and the new pull request dialog keep them
  const filter = params.filter ?? "";
  const sort = SORT_OPTIONS.find((option) => option.value === params.sort)?.value ?? "board";
  const hideClean = params.hideClean === "1";
  const setParams = (change: RepoParams) => navigate(repoHref(repoKey, { ...params, ...change }), true);
  const setFilter = (value: string) => setParams({ filter: value });
  const setSort = (value: WorktreeSort) => setParams({ sort: value === "board" ? undefined : value });
  const config = useConfig();
  const stats = useBranchStatsOf(local.worktrees);
  const finished = useFinished(clonePaths(local), Boolean(local.origin)).data;
  const finishedAt = new Map<string, PruneCandidate>(
    (finished?.candidates ?? []).flatMap((candidate) => (candidate.worktree ? [[candidate.worktree, candidate]] : [])),
  );

  const matching = local.worktrees.filter((worktree) => matchesWorktree(worktree, filter));
  const idle = local.idleDefault;
  const shownIdle =
    idle?.name.toLowerCase().includes(filter.trim().toLowerCase()) &&
    !(hideClean && idle.ahead === 0 && idle.behind === 0)
      ? idle
      : undefined;
  const cleanCount = matching.filter(isClean).length;
  const shown = sortWorktrees(hideClean ? matching.filter((worktree) => !isClean(worktree)) : matching, sort, stats);
  const commitsOf = (worktree: WorktreeState, branchOnly: boolean) =>
    repoHref(repoKey, {
      tab: "commits",
      worktree: worktree.path === local.path ? undefined : worktree.path,
      branchOnly: branchOnly ? "1" : undefined,
    });

  return (
    <div className="space-y-2">
      {local.worktrees.length > 1 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          {/* not the board's FilterBox: its shortcut works on the board only */}
          <div className="relative w-full sm:w-64">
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
              className="h-8 pl-8"
            />
          </div>
          <Segmented label="Sort worktrees" value={sort} options={SORT_OPTIONS} onChange={setSort} />
          <Button
            type="button"
            size="xs"
            variant={hideClean ? "secondary" : "ghost"}
            aria-pressed={hideClean}
            title="Hide worktrees with nothing to commit, push or pull"
            onClick={() => setParams({ hideClean: hideClean ? undefined : "1" })}
          >
            Hide clean{cleanCount > 0 && ` (${cleanCount})`}
          </Button>
        </div>
      )}
      {shown.length === 0 && !shownIdle ? (
        <p className="text-sm text-muted-foreground">
          {matching.length === 0 ? "No worktree matches the filter." : "Every worktree here is clean."}
        </p>
      ) : (
        <ul className="divide-y rounded-lg border">
          {shownIdle && <IdleDefaultRow repo={local} branch={shownIdle} onGitHub={onGitHub} />}
          {shown.map((worktree) => {
            const pull =
              onGitHub && worktree.branch && worktree.branch !== onGitHub.defaultBranch
                ? onGitHub.pulls.find((candidate) => candidate.headRef === worktree.branch)
                : undefined;
            return (
              <WorktreeRow
                key={worktree.path}
                repo={local}
                worktree={worktree}
                stats={stats.get(worktree.path)}
                pull={onGitHub && pull ? { slug: onGitHub.slug, pull } : undefined}
                finished={finishedAt.get(worktree.path)}
                farBehind={config?.worktreeFarBehind ?? DEFAULT_FAR_BEHIND}
                staleDays={config?.worktreeStaleDays ?? DEFAULT_STALE_DAYS}
                now={now}
                commitsHref={commitsOf(worktree, false)}
                branchCommitsHref={commitsOf(worktree, true)}
                onCreatePull={
                  canOpenPull(local, worktree, onGitHub)
                    ? () => openOverlay(repoHref(repoKey, { ...params, newPull: worktree.path }))
                    : undefined
                }
                onPrune={onPrune}
              />
            );
          })}
        </ul>
      )}
    </div>
  );
}

/**
 * The default branch while no worktree has it checked out: how it compares with its upstream and
 * with GitHub, a fast-forward pull that moves it without checking it out, and a switch of the main
 * clone to it.
 */
function IdleDefaultRow({
  repo,
  branch,
  onGitHub,
}: {
  repo: LocalRepo;
  branch: IdleDefaultBranch;
  onGitHub: RemoteRepo | null;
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
  // GitHub's tip of the branch, when origin's copy here is not at it: a fetch would bring news
  const githubSha = onGitHub?.defaultBranch === branch.name ? onGitHub.defaultBranchSha : null;
  const unfetched = githubSha && branch.upstreamOid && githubSha !== branch.upstreamOid ? githubSha : null;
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
        <span className="ml-auto flex items-center gap-1">
          <WorkChips changed={0} untracked={0} ahead={branch.ahead} behind={branch.behind} />
          {branch.ahead === 0 && branch.behind === 0 && !unfetched && (
            <span className="text-xs text-muted-foreground/60">up to date</span>
          )}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground/70">
        <span>{branch.upstream ? `tracks ${branch.upstream}` : "no upstream branch"}</span>
        <span className="font-mono">{branch.head}</span>
        {unfetched && (
          <span className="text-warn" title={`GitHub has ${branch.name} at ${unfetched}`}>
            GitHub is at {unfetched.slice(0, 7)}, not fetched yet
          </span>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {branch.upstream && (branch.behind > 0 || unfetched) && (
          <Button
            variant="outline"
            size="xs"
            disabled={action.isPending}
            title={`Fetch ${branch.upstream} and fast-forward ${branch.name} to it, without checking it out`}
            onClick={() => action.mutate("pull")}
          >
            <ArrowDown /> {running("pull") ? "Pulling" : "Pull"}
          </Button>
        )}
        {main && (
          <Button
            variant="ghost"
            size="xs"
            disabled={action.isPending || mainDirty}
            title={
              mainDirty
                ? `The main clone has uncommitted changes on ${main.branch ?? "a detached HEAD"}; commit them first`
                : `Switch the main clone from ${main.branch ?? "a detached HEAD"} to ${branch.name}`
            }
            onClick={() => action.mutate("switch")}
          >
            <GitBranch /> {running("switch") ? "Switching" : "Switch main clone"}
          </Button>
        )}
      </div>
    </li>
  );
}

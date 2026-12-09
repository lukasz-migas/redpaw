/**
 * The worktrees tab of the repo page: every worktree of the repo's clones, which can be filtered by
 * branch or folder, sorted by local changes or by their newest commit, and narrowed to those with
 * something going on.
 */

import { Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import { canOpenPull, hasLocalWork } from "../../shared/board.ts";
import {
  type BranchStats,
  DEFAULT_FAR_BEHIND,
  DEFAULT_STALE_DAYS,
  type LocalRepo,
  type PruneCandidate,
  type RemoteRepo,
  type WorktreeState,
} from "../../shared/types.ts";
import { useBranchStatsOf, useConfig, useFinished } from "../api.ts";
import { navigate, type RepoParams, repoHref } from "../route.ts";
import { WorktreeRow } from "./WorktreeRow.tsx";

export type WorktreeSort = "board" | "changes" | "recent";

const SORT_OPTIONS: { value: WorktreeSort; label: string }[] = [
  { value: "board", label: "Folder" },
  { value: "changes", label: "Changes first" },
  { value: "recent", label: "Recent" },
];

/** One worktree of each clone, which names that clone; a repo row can hold several clones. */
export function clonePaths(local: LocalRepo): string[] {
  return [...new Map(local.worktrees.map((worktree) => [worktree.clone ?? "", worktree.path])).values()];
}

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
      {shown.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {matching.length === 0 ? "No worktree matches the filter." : "Every worktree here is clean."}
        </p>
      ) : (
        <ul className="divide-y rounded-lg border">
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
                    ? () => navigate(repoHref(repoKey, { ...params, newPull: worktree.path }))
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

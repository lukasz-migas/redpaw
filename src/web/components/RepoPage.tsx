/**
 * One repo on its own page, in tabs: worktrees with their changes and commit form, the commit history,
 * pull requests, issues, Actions runs, the release draft and the health checks.
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CirclePlus, ExternalLink, Eye, EyeOff, GitBranchMinus, Pin, RefreshCw } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { clonePaths, type RepoRow } from "../../shared/board.ts";
import { findGroup, inGroup } from "../../shared/groups.ts";
import { healthSummary } from "../../shared/health.ts";
import type { Pin as PinEntry, RepoGroup, ShortcutAction } from "../../shared/types.ts";
import { ago, post, useConfig, useHealth } from "../api.ts";
import {
  closeOverlay,
  currentGroup,
  issueHref,
  navigate,
  pullHref,
  type RepoParams,
  repoHref,
  searchHref,
} from "../route.ts";
import { shortcutHint, useShortcut } from "../shortcuts.ts";
import { tracked } from "../toast.ts";
import { Breadcrumbs } from "./Breadcrumbs.tsx";
import { RepoGroupsButton } from "./GroupPicker.tsx";
import { NewPullDialog } from "./NewPullDialog.tsx";
import { PruneDialog } from "./PruneDialog.tsx";
import { RepoRelease } from "./ReleasesTab.tsx";
import { RepoActions } from "./RepoActions.tsx";
import { RepoCommits } from "./RepoCommits.tsx";
import { RepoHealthPanel } from "./RepoHealth.tsx";
import { RepoWorktrees } from "./RepoWorktrees.tsx";
import { Section } from "./Section.tsx";
import { ShortcutKey } from "./ShortcutKey.tsx";
import { CheckIcon, ChecksLink, MergeBadge, REVIEW_LABEL } from "./status.tsx";

export type RepoTab = "worktrees" | "commits" | "pulls" | "issues" | "actions" | "release" | "health";

/** The names of a repo address that belong to each tab: its search, filters and sort. */
const TAB_PARAMS: Partial<Record<RepoTab, readonly (keyof RepoParams)[]>> = {
  worktrees: ["filter", "sort", "hideClean"],
  commits: ["q", "commit", "worktree", "ref", "branchOnly"],
};

/** What each tab of each repo page had in its address last, by repo key and tab. */
const lastOfTab = new Map<string, RepoParams>();

/**
 * The address of the tab `to` of a repo page, leaving the tab that `params` shows. Each tab keeps
 * its own settings: the tab left is remembered with its own, and `to` comes back with what it had last.
 */
export function leaveTabHref(repoKey: string, params: RepoParams, to: RepoTab): string {
  // no tab in the address is the first one, worktrees, for a repo with a clone (the only one with settings)
  const from = (params.tab ?? "worktrees") as RepoTab;
  const own = Object.fromEntries((TAB_PARAMS[from] ?? []).map((name) => [name, params[name]]));
  lastOfTab.set(`${repoKey}\n${from}`, own);
  return repoHref(repoKey, { ...lastOfTab.get(`${repoKey}\n${to}`), tab: to });
}

/** The shortcut that shows each tab. */
const TAB_SHORTCUT = {
  worktrees: "repoWorktrees",
  commits: "repoCommits",
  pulls: "repoPulls",
  issues: "repoIssues",
  actions: "repoActions",
  release: "repoRelease",
  health: "repoHealth",
} as const satisfies Record<RepoTab, ShortcutAction>;

const TAB_LABEL: Record<RepoTab, string> = {
  worktrees: "Worktrees and files",
  commits: "Commits",
  pulls: "Pull requests",
  issues: "Issues",
  actions: "Actions",
  release: "Release",
  health: "Health",
};

function AllOnGitHub({ href, shown, total }: { href: string; shown: number; total: number }) {
  if (total <= shown) return null;
  return (
    <a className="text-xs text-muted-foreground hover:underline" href={href} target="_blank" rel="noreferrer">
      all {total} on GitHub
    </a>
  );
}

export function RepoPage({
  repoKey,
  params,
  row,
  hidden,
  now,
  onToggleHidden,
  onPin,
  onNewIssue,
  pinnedIds,
  onPinRun,
  groups = [],
  onSaveGroups,
  onEditGroups,
}: {
  /** The row key the address names. */
  repoKey: string;
  /** Tab, search and commit from the address. */
  params: RepoParams;
  /** The repo to show; null when the address names a repo the board does not know. */
  row: RepoRow | null;
  hidden: boolean;
  now: number;
  onToggleHidden: () => void;
  /** Open the pin picker for this repo. */
  onPin: () => void;
  onNewIssue: () => void;
  /** Ids of the pinned workflows, to mark runs that are pinned already. */
  pinnedIds: Set<string>;
  /** Pin the workflow and branch of a run straight away. */
  onPinRun: (pin: PinEntry) => void;
  /** The user's repo groups, to put this repo in or take it out of. */
  groups?: RepoGroup[];
  onSaveGroups?: (groups: RepoGroup[]) => void;
  /** Open the settings of the groups. */
  onEditGroups?: () => void;
}) {
  const tab = params.tab as RepoTab | undefined;
  // each tab is an entry of its own in the history, so back returns to the previous tab; each keeps
  // its own search, filters and sort, which come back with it
  const setTab = (name: RepoTab) => navigate(leaveTabHref(repoKey, params, name));
  const shortcuts = useConfig()?.shortcuts;
  // the board links below keep the group the board shows, when this repo is in it
  const boardGroup = findGroup(groups, currentGroup());
  const linkGroup = boardGroup && inGroup(boardGroup, repoKey) ? boardGroup.name : undefined;
  const newIssueKeys = shortcuts?.newIssue ?? [];
  // a tab the repo does not have is ignored below, as when it is picked by other means
  useShortcut("repoWorktrees", () => setTab("worktrees"));
  useShortcut("repoCommits", () => setTab("commits"));
  useShortcut("repoPulls", () => setTab("pulls"));
  useShortcut("repoIssues", () => setTab("issues"));
  useShortcut("repoActions", () => setTab("actions"));
  useShortcut("repoRelease", () => setTab("release"));
  useShortcut("repoHealth", () => setTab("health"));
  const queryClient = useQueryClient();
  const { health: allHealth, error: healthError } = useHealth();
  const health = allHealth?.get(repoKey);
  const fetchRemotes = useMutation({
    mutationFn: (path: string) => {
      const name = row?.name ?? path;
      return tracked(() => post("/api/git/fetch", { path }), `Fetching ${name}`, `Fetched ${name}`, { history: true });
    },
    // the default branch may have moved on origin
    onSuccess: () => {
      for (const key of ["branch-stats", "finished"]) void queryClient.invalidateQueries({ queryKey: [key] });
    },
  });
  const [pruning, setPruning] = useState(false);
  const back = <Breadcrumbs />;
  if (!row) {
    return (
      <div className="space-y-3">
        {back}
        <p className="text-sm text-muted-foreground">This repository is not on the board.</p>
      </div>
    );
  }
  const { local, remote } = row;
  const onGitHub = remote && !remote.error ? remote : null;
  const tabs: RepoTab[] = [
    ...(local ? (["worktrees", "commits"] as const) : []),
    ...(onGitHub ? (["pulls", "issues", "actions"] as const) : []),
    ...(local ? (["release", "health"] as const) : []),
  ];
  // a tab the repo does not have (no clone, or no GitHub data) falls back to the first one
  const shown = tab && tabs.includes(tab) ? tab : tabs[0];
  // the address names the worktree by path; only one of this repo opens the dialog
  const newPullPath = local?.worktrees.find((worktree) => worktree.path === params.newPull)?.path ?? null;
  const counts: Partial<Record<RepoTab, number>> = {
    worktrees: local?.worktrees.length,
    pulls: onGitHub?.pullCount,
    issues: onGitHub?.issueCount,
    health: health && healthSummary(health).issues.length,
  };

  return (
    <article className="space-y-6">
      <header className="space-y-2">
        {back}
        <h1 className="flex items-center gap-2 text-lg font-semibold">
          <span className="truncate">
            <span className="font-normal text-muted-foreground">{row.owner}/</span>
            {row.name}
          </span>
          {remote && <ChecksLink repoKey={repoKey} state={remote.defaultBranchChecks} />}
          {hidden && <Badge variant="outline">hidden</Badge>}
        </h1>
        <p className="truncate font-mono text-xs text-muted-foreground">
          {local?.path ?? "Not cloned on this machine"}
        </p>
        <div className="flex flex-wrap gap-2 pt-1">
          {remote && (
            <Button asChild variant="outline" size="sm">
              <a href={remote.url} target="_blank" rel="noreferrer">
                <ExternalLink /> GitHub
              </a>
            </Button>
          )}
          {local?.origin && (
            <Button
              variant="outline"
              size="sm"
              disabled={fetchRemotes.isPending}
              onClick={() => fetchRemotes.mutate(local.path)}
            >
              <RefreshCw className={cn(fetchRemotes.isPending && "animate-spin")} /> Fetch
            </Button>
          )}
          {local?.origin && local.worktrees.length > 0 && (
            <Button variant="outline" size="sm" title="Prune worktrees and branches" onClick={() => setPruning(true)}>
              <GitBranchMinus /> Prune
            </Button>
          )}
          {onGitHub && (
            <Button variant="outline" size="sm" onClick={onPin}>
              <Pin /> Pin workflow
            </Button>
          )}
          {onSaveGroups && onEditGroups && (
            <RepoGroupsButton repoKey={row.key} groups={groups} onSave={onSaveGroups} onEdit={onEditGroups} />
          )}
          <Button variant="ghost" size="sm" onClick={onToggleHidden}>
            {hidden ? <Eye /> : <EyeOff />} {hidden ? "Show on board" : "Hide from board"}
          </Button>
        </div>
        {pruning && local && (
          // one worktree of each clone on this row names that clone; a row can hold several clones
          <PruneDialog
            paths={clonePaths(local)}
            onClose={() => {
              setPruning(false);
              void queryClient.invalidateQueries({ queryKey: ["finished"] });
            }}
          />
        )}
        {remote?.error && <p className="text-sm text-bad">GitHub: {remote.error}</p>}
        {remote?.stale && <p className="text-sm text-warn">GitHub data is out of date: {remote.stale}</p>}
      </header>

      {tabs.length > 0 && (
        // the border sits on the inner row, so the tabs' -mb-px overlap stays inside the scroll area
        <div className="-mx-4 overflow-x-auto px-4">
          <div role="tablist" aria-label="Repository" className="flex min-w-max gap-1 border-b">
            {tabs.map((name) => (
              <button
                key={name}
                type="button"
                role="tab"
                aria-selected={name === shown}
                onClick={() => setTab(name)}
                className={cn(
                  "-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm whitespace-nowrap outline-none focus-visible:bg-muted/50",
                  name === shown
                    ? "border-foreground font-medium text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                {TAB_LABEL[name]}
                {counts[name] !== undefined && (
                  <span className="rounded-full px-1.5 text-xs tabular-nums text-muted-foreground">{counts[name]}</span>
                )}
                <ShortcutKey combo={shortcuts?.[TAB_SHORTCUT[name]][0]} does="show this tab" />
              </button>
            ))}
          </div>
        </div>
      )}

      {shown === "worktrees" && local && (
        <div role="tabpanel" className="space-y-2">
          {local.error && <p className="text-sm text-bad">{local.error}</p>}
          <RepoWorktrees
            repoKey={repoKey}
            local={local}
            onGitHub={onGitHub}
            params={params}
            now={now}
            onPrune={() => setPruning(true)}
          />
        </div>
      )}

      {shown === "commits" && local && (
        <div role="tabpanel">
          <RepoCommits
            key={local.path}
            repo={local}
            githubSlug={onGitHub?.slug ?? null}
            now={now}
            params={params}
            onParams={(next, replace) => navigate(repoHref(repoKey, { ...params, tab: "commits", ...next }), replace)}
          />
        </div>
      )}

      {shown === "actions" && remote && (
        <div role="tabpanel">
          <RepoActions remote={remote} now={now} pinnedIds={pinnedIds} onPin={onPinRun} />
        </div>
      )}

      {shown === "release" && local && (
        <div role="tabpanel">
          <RepoRelease repoKey={repoKey} now={now} />
        </div>
      )}

      {shown === "health" && local && (
        <div role="tabpanel">
          <RepoHealthPanel health={health} error={healthError} hidden={hidden} />
        </div>
      )}

      {shown === "pulls" && remote && (
        <div role="tabpanel">
          <Section
            title={`Open pull requests ${remote.pullCount}`}
            aside={
              <div className="flex items-center gap-3">
                <a
                  className="text-xs text-muted-foreground hover:underline"
                  href={searchHref("pulls", remote.slug, linkGroup)}
                >
                  search all pull requests
                </a>
                <AllOnGitHub href={`${remote.url}/pulls`} shown={remote.pulls.length} total={remote.pullCount} />
              </div>
            }
          >
            {remote.pulls.length === 0 ? (
              <p className="text-sm text-muted-foreground">No open pull requests.</p>
            ) : (
              <ul className="divide-y rounded-lg border">
                {remote.pulls.map((pull) => (
                  <li key={pull.number}>
                    <a
                      href={pullHref(remote.slug, pull.number)}
                      data-row={pull.url}
                      className="block space-y-0.5 px-3 py-2 hover:bg-muted/50"
                    >
                      <div className="flex items-center gap-2 text-sm">
                        <CheckIcon state={pull.checks} />
                        <span className="truncate">{pull.title}</span>
                        {pull.isDraft && <Badge variant="outline">draft</Badge>}
                        <MergeBadge mergeable={pull.mergeable} isDraft={pull.isDraft} />
                      </div>
                      <div className="truncate pl-6 text-xs text-muted-foreground">
                        #{pull.number} by {pull.author ?? "unknown"}, {ago(pull.updatedAt, now)} ago
                        {pull.reviewDecision && `, ${REVIEW_LABEL[pull.reviewDecision]}`}
                      </div>
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </div>
      )}

      {shown === "issues" && remote && (
        <div role="tabpanel">
          <Section
            title={`Open issues ${remote.issueCount}`}
            aside={
              <div className="flex items-center gap-3">
                <a
                  className="text-xs text-muted-foreground hover:underline"
                  href={searchHref("issues", remote.slug, linkGroup)}
                >
                  search all issues
                </a>
                <Button size="sm" onClick={onNewIssue} title={`New issue${shortcutHint(newIssueKeys)}`}>
                  <CirclePlus /> New issue
                </Button>
              </div>
            }
          >
            {remote.issues.length === 0 ? (
              <p className="text-sm text-muted-foreground">No open issues.</p>
            ) : (
              <ul className="divide-y rounded-lg border">
                {remote.issues.map((issue) => (
                  <li key={issue.number}>
                    <a
                      href={issueHref(remote.slug, issue.number)}
                      data-row={issue.url}
                      className="block space-y-0.5 px-3 py-2 hover:bg-muted/50"
                    >
                      <div className="flex items-center gap-2 text-sm">
                        <span className="truncate">{issue.title}</span>
                        {issue.labels.map((label) => (
                          <Badge key={label.name} variant="outline" className="shrink-0">
                            <span className="size-2 rounded-full" style={{ background: `#${label.color}` }} />
                            {label.name}
                          </Badge>
                        ))}
                      </div>
                      <div className="truncate text-xs text-muted-foreground">
                        #{issue.number} by {issue.author ?? "unknown"}, {ago(issue.updatedAt, now)} ago
                        {issue.assignees.length > 0 && `, assigned to ${issue.assignees.join(", ")}`}
                      </div>
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </div>
      )}
      {onGitHub && newPullPath && (
        <NewPullDialog
          path={newPullPath}
          onClose={() => closeOverlay(repoHref(repoKey, { ...params, newPull: undefined }))}
        />
      )}
    </article>
  );
}

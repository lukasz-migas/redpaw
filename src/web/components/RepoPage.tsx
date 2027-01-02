/**
 * One repo on its own page, in tabs: worktrees with their changes and commit form, the commit history,
 * pull requests, issues, Actions runs, the release draft, the health checks and insights.
 */

import { type QueryClient, useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, CirclePlus, CloudDownload, Eye, EyeOff, GitBranchMinus, RefreshCw, Trash2 } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { clonePaths, localKey, type RepoRow, worktreeClonePaths } from "../../shared/board.ts";
import { healthSummary } from "../../shared/health.ts";
import type { Pin as PinEntry, RepoGroup, ShortcutAction, Snapshot, WorktreeState } from "../../shared/types.ts";
import { post, repoRunsKey, useConfig, useHealth } from "../api.ts";
import { closeOverlay, navigate, type RepoParams, repoHref } from "../route.ts";
import { shortcutHint, useShortcut } from "../shortcuts.ts";
import { tracked } from "../toast.ts";
import { IssuesTab, PullsTab } from "./BoardTabs.tsx";
import { Breadcrumbs } from "./Breadcrumbs.tsx";
import { ErrorText } from "./form.tsx";
import { GitHubLink } from "./GitHubLink.tsx";
import { RepoGroupsButton } from "./GroupPicker.tsx";
import { NewPullDialog } from "./NewPullDialog.tsx";
import { NewWorktreeDialog } from "./NewWorktreeDialog.tsx";
import { InsightsLoading } from "./PageLoading.tsx";
import { PruneDialog } from "./PruneDialog.tsx";
import { ReadStatus } from "./ReadStatus.tsx";
import { RepoRelease } from "./ReleasesTab.tsx";
import { RemotePruneDialog } from "./RemotePruneDialog.tsx";
import { RepoActions } from "./RepoActions.tsx";
import { RepoCommits } from "./RepoCommits.tsx";
import { RepoHealthPanel } from "./RepoHealth.tsx";
import { RepoWorktrees } from "./RepoWorktrees.tsx";
import { TOOLBAR_TEXT } from "./SearchFilterBar.tsx";
import { ShortcutKey } from "./ShortcutKey.tsx";
import { ChecksLink } from "./status.tsx";

const MultiCommitDialog = lazy(() =>
  import("./MultiCommitDialog.tsx").then((module) => ({ default: module.MultiCommitDialog })),
);

const InsightsTab = lazy(() => import("./InsightsTab.tsx").then((module) => ({ default: module.InsightsTab })));

export type RepoTab = "worktrees" | "commits" | "pulls" | "issues" | "actions" | "release" | "health" | "insights";

/** Hides the text of a button beside the title, leaving its icon and tooltip, when the row lacks the room for it. */
const HEADER_TEXT = "@max-[44rem]/toolbar:sr-only";
const PRUNE_MENU_ITEM =
  "flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 outline-none data-highlighted:bg-accent data-highlighted:text-accent-foreground data-disabled:opacity-50";

/** The names of a repo address that belong to each tab: its search, filters and sort. */
const TAB_PARAMS: Partial<Record<RepoTab, readonly (keyof RepoParams)[]>> = {
  worktrees: ["filter", "sort", "hideClean"],
  commits: ["q", "commit", "worktree", "ref", "branchOnly"],
  issues: ["q", "gh", "state", "label", "assignee", "author", "nolabel", "noassignee", "sort"],
  pulls: ["q", "gh", "state", "label", "assignee", "author", "nolabel", "noassignee", "sort"],
  insights: ["period", "metric", "bots", "generated"],
};

/** What each tab of each repo page had in its address last, by repo key and tab. */
const lastOfTab = new Map<string, RepoParams>();

/**
 * The address of the tab `to` of a repo page, leaving the tab `from` that `params` shows. Each tab
 * keeps its own settings: the tab left is remembered with its own, and `to` comes back with what
 * it had last. `from` is the tab shown, which is the repo's first one when the address names none.
 */
export function leaveTabHref(repoKey: string, params: RepoParams, to: RepoTab, from: RepoTab): string {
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
  insights: "repoInsights",
} as const satisfies Record<RepoTab, ShortcutAction>;

const TAB_LABEL: Record<RepoTab, string> = {
  worktrees: "Worktrees",
  commits: "Commits",
  pulls: "Pull requests",
  issues: "Issues",
  actions: "Actions",
  release: "Release",
  health: "Health",
  insights: "Insights",
};

const WORKTREE_READS = new Set(["changes", "file-diff", "branch-stats", "refs", "commits", "has-commit"]);

/** Refresh one board row and the extra data the open tab reads. GitHub searches follow the snapshot. */
export async function refreshRepoPage(
  client: QueryClient,
  key: string,
  tab: RepoTab | undefined,
  worktrees: Pick<WorktreeState, "path">[] = [],
  slug = key,
): Promise<void> {
  await post("/api/repo/refresh", { key });
  if (tab === "actions") {
    await client.refetchQueries({ queryKey: repoRunsKey(slug), type: "active", exact: true }, { cancelRefetch: false });
  } else if (tab === "insights") {
    await client.refetchQueries({ queryKey: ["insights", key], type: "active" });
  } else if (tab === "release" || tab === "health") {
    await client.refetchQueries({ queryKey: [tab === "release" ? "releases" : "health"], type: "active" });
    if (tab === "health") {
      await client.refetchQueries({ queryKey: ["health-branch-rules"], type: "active" });
    }
  } else if (tab === "worktrees" || tab === "commits") {
    const paths = new Set(worktrees.map((tree) => tree.path));
    await client.refetchQueries(
      {
        type: "active",
        predicate: ({ queryKey: [kind, target] }) => {
          if (kind === "finished") {
            return Array.isArray(target) && target.length > 0 && target.every((path) => paths.has(path));
          }
          if (kind === "commit-info") return target === slug.toLowerCase();
          return (
            typeof kind === "string" && WORKTREE_READS.has(kind) && typeof target === "string" && paths.has(target)
          );
        },
      },
      { cancelRefetch: false },
    );
  }
}

export function RepoPage({
  repoKey,
  params,
  row,
  snapshot,
  connected,
  readOnly,
  hidden,
  now,
  signedIn,
  onToggleHidden,
  onPin,
  onRunWorkflow,
  onNewIssue,
  resumePullBranch,
  resumeReleaseVersion,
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
  snapshot: Snapshot;
  connected: boolean;
  readOnly: boolean;
  hidden: boolean;
  now: number;
  /** Whether GitHub is signed in, for the issues tab. */
  signedIn: boolean;
  onToggleHidden: () => void;
  /** Open the pin picker for this repo. */
  onPin: () => void;
  onRunWorkflow?: (slug: string) => void;
  onNewIssue: () => void;
  /** A resumed PR draft must still belong to this branch after the plan refreshes. */
  resumePullBranch?: string;
  /** The release report already checked when the draft was resumed. */
  resumeReleaseVersion?: string;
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
  const local = row?.local ?? null;
  const remote = row?.remote ?? null;
  const onGitHub = remote && !remote.error ? remote : null;
  const tabs: RepoTab[] = [
    ...(local ? (["worktrees", "commits"] as const) : []),
    ...(onGitHub ? (["pulls", "issues", "actions"] as const) : []),
    ...(local ? (["release"] as const) : []),
    ...(local || remote ? (["health"] as const) : []),
    ...(local || onGitHub ? (["insights"] as const) : []),
  ];
  // a tab the repo does not have (no clone, or no GitHub data) falls back to the first one
  const shown = tab && tabs.includes(tab) ? tab : tabs[0];
  // on a phone the tabs are wider than the page: scroll them, but not the page, to the one shown
  const tabStrip = useRef<HTMLDivElement>(null);
  const tabCount = tabs.length;
  useEffect(() => {
    const strip = tabStrip.current;
    const chosen = strip?.querySelector('[aria-selected="true"]');
    if (!strip || !chosen || !shown || !tabCount) return;
    const [outer, inner] = [strip.getBoundingClientRect(), chosen.getBoundingClientRect()];
    strip.scrollLeft += inner.left + inner.width / 2 - (outer.left + outer.width / 2);
  }, [shown, tabCount]);
  // each tab is an entry of its own in the history, so back returns to the previous tab; each keeps
  // its own search, filters and sort, which come back with it
  const setTab = (name: RepoTab) => {
    if (shown) navigate(leaveTabHref(repoKey, params, name, shown));
  };
  const config = useConfig();
  const shortcuts = config?.shortcuts;
  const newIssueKeys = shortcuts?.newIssue ?? [];
  // a tab the repo does not have is ignored below, as when it is picked by other means
  useShortcut("repoWorktrees", () => setTab("worktrees"));
  useShortcut("repoCommits", () => setTab("commits"));
  useShortcut("repoPulls", () => setTab("pulls"));
  useShortcut("repoIssues", () => setTab("issues"));
  useShortcut("repoActions", () => setTab("actions"));
  useShortcut("repoRelease", () => setTab("release"));
  useShortcut("repoHealth", () => setTab("health"));
  useShortcut("repoInsights", () => setTab("insights"));
  const queryClient = useQueryClient();
  const clones = snapshot.local.filter((repo) => localKey(repo) === repoKey);
  const slug = remote?.slug ?? local?.slug ?? config?.remoteOnly.find((entry) => entry.toLowerCase() === repoKey);
  const localReads = clones.map(({ path }) => snapshot.localReads?.[path]);
  const at = localReads.every((read) => read?.at) ? localReads.flatMap((read) => read?.at ?? []).sort()[0] : null;
  const localReading = snapshot.localReading;
  const githubRead = snapshot.remoteReads?.[repoKey];
  const refresh = useMutation({
    mutationFn: () => refreshRepoPage(queryClient, repoKey, shown, local?.worktrees, slug),
    onSettled: () => {
      if (!connected) return queryClient.invalidateQueries({ queryKey: ["snapshot"], exact: true });
    },
  });
  const { health: allHealth, error: healthError, updating: healthUpdating } = useHealth();
  const health = allHealth?.get(repoKey);
  const fetchRemotes = useMutation({
    mutationFn: (path: string) => {
      const name = row?.name ?? path;
      return tracked(() => post("/api/git/fetch", { path }), `Fetching ${name}`, `Fetched ${name}`, { history: true });
    },
    // the default branch may have moved on origin
    onSuccess: () => {
      for (const queryKey of [["branch-stats"], ["finished"], ["insights", repoKey, "commits"]]) {
        void queryClient.invalidateQueries({ queryKey });
      }
    },
  });
  const [pruning, setPruning] = useState<"local" | "github" | null>(null);
  const prunePaths = local ? clonePaths(local) : [];
  const canPruneLocal = Boolean(local?.origin && prunePaths.length > 0);
  const canPruneGitHub = Boolean(signedIn && onGitHub && !onGitHub.isArchived);
  const [committing, setCommitting] = useState(false);
  const [newWorktree, setNewWorktree] = useState(false);
  const back = <Breadcrumbs />;
  const refreshButton = (
    <Button
      variant="outline"
      size="sm"
      title="Refresh: read this repository's local and GitHub state again"
      disabled={readOnly || refresh.isPending}
      onClick={() => refresh.mutate()}
    >
      <RefreshCw className={cn(refresh.isPending && "animate-spin")} /> <span className={HEADER_TEXT}>Refresh</span>
    </Button>
  );
  const githubStatus = slug && (
    <ReadStatus
      label="GitHub"
      at={githubRead?.at}
      now={now}
      cached={githubRead?.cached || (!connected && Boolean(githubRead?.at))}
      refreshing={snapshot.remoteReading === true || snapshot.remoteReading?.includes(repoKey)}
      error={githubRead?.error}
    />
  );
  if (!row) {
    return (
      <div className="space-y-3">
        {back}
        {slug ? (
          <>
            <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">{slug}</h1>
            <div className="flex flex-wrap items-center gap-3">
              {refreshButton}
              {githubStatus}
            </div>
            <ErrorText error={refresh.error ?? githubRead?.error} />
          </>
        ) : (
          <p className="text-sm text-muted-foreground">This repository is not on the board.</p>
        )}
      </div>
    );
  }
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
        <div className="@container/toolbar">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <div className="flex min-w-0 items-center gap-1 sm:flex-1 sm:basis-80">
              <h1 className="flex min-w-0 items-center gap-2 text-2xl leading-tight font-semibold tracking-tight md:text-3xl">
                <span className="truncate" title={`${row.owner}/${row.name}`}>
                  <span className="font-normal text-muted-foreground">{row.owner}/</span>
                  {row.name}
                </span>
                {remote && <ChecksLink repoKey={repoKey} state={remote.defaultBranchChecks} />}
                {hidden && <Badge variant="outline">hidden</Badge>}
              </h1>
              <div className="flex shrink-0 items-center text-muted-foreground">
                {remote && <GitHubLink href={remote.url} />}
                {onSaveGroups && onEditGroups && (
                  <RepoGroupsButton repoKey={row.key} groups={groups} onSave={onSaveGroups} onEdit={onEditGroups} />
                )}
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={hidden ? "Show on board" : "Hide from board"}
                  title={hidden ? "Show on board" : "Hide from board"}
                  onClick={onToggleHidden}
                >
                  {hidden ? <Eye /> : <EyeOff />}
                </Button>
              </div>
            </div>
            <div className="flex flex-wrap gap-2 sm:ml-auto">
              {refreshButton}
              {!readOnly && local && worktreeClonePaths(local).length > 0 && (
                <Button variant="outline" size="sm" onClick={() => setNewWorktree(true)}>
                  <CirclePlus /> New worktree
                </Button>
              )}
              {local?.origin && !local.error && (
                <Button
                  variant="outline"
                  size="sm"
                  title="Fetch from the remotes"
                  disabled={fetchRemotes.isPending}
                  onClick={() => fetchRemotes.mutate(local.path)}
                >
                  <CloudDownload className={cn(fetchRemotes.isPending && "animate-pulse")} />{" "}
                  <span className={HEADER_TEXT}>Fetch</span>
                </Button>
              )}
              {(canPruneLocal || canPruneGitHub) && (
                <DropdownMenu.Root modal={false}>
                  <DropdownMenu.Trigger asChild>
                    <Button variant="outline" size="sm" title="Prune" disabled={readOnly}>
                      <GitBranchMinus /> <span className={HEADER_TEXT}>Prune</span>
                      <ChevronDown className="size-3 text-muted-foreground" />
                    </Button>
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content
                      align="end"
                      sideOffset={4}
                      className="z-50 min-w-52 rounded-lg border bg-popover p-1 text-sm text-popover-foreground shadow-md outline-none"
                    >
                      <DropdownMenu.Item
                        className={PRUNE_MENU_ITEM}
                        disabled={!canPruneLocal}
                        onSelect={() => setPruning("local")}
                      >
                        <GitBranchMinus className="size-4" /> Prune worktrees and branches
                      </DropdownMenu.Item>
                      <DropdownMenu.Item
                        className={PRUNE_MENU_ITEM}
                        disabled={!canPruneGitHub}
                        onSelect={() => setPruning("github")}
                      >
                        <Trash2 className="size-4" /> Prune GitHub branches
                      </DropdownMenu.Item>
                    </DropdownMenu.Content>
                  </DropdownMenu.Portal>
                </DropdownMenu.Root>
              )}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <span className="min-w-0 truncate font-mono" title={local?.path}>
            {local?.path ?? "Not cloned on this machine"}
          </span>
          {local && (
            <ReadStatus
              label="Local Git"
              at={at}
              now={now}
              cached={(!connected && Boolean(at)) || localReads.some((read) => read?.cached)}
              refreshing={localReading === true || clones.some(({ path }) => localReading?.includes(path))}
              error={localReads.find((read) => read?.error)?.error}
            />
          )}
          {githubStatus}
        </div>
        <ErrorText error={refresh.error} />
        {pruning === "local" && local && (
          // one worktree of each clone on this row names that clone; a row can hold several clones
          <PruneDialog
            paths={prunePaths}
            onClose={() => {
              setPruning(null);
              void queryClient.invalidateQueries({ queryKey: ["finished"] });
            }}
          />
        )}
        {pruning === "github" && onGitHub && <RemotePruneDialog repo={onGitHub} onClose={() => setPruning(null)} />}
        {committing && (
          // outside the worktrees tab, so switching tabs keeps its choices and drafts
          <Suspense fallback={null}>
            <MultiCommitDialog open rows={[row]} onClose={() => setCommitting(false)} />
          </Suspense>
        )}
        {remote?.error && <p className="text-sm text-bad">GitHub: {remote.error}</p>}
        {remote?.stale && <p className="text-sm text-warn">GitHub data is out of date: {remote.stale}</p>}
      </header>

      {newWorktree && !readOnly && local && <NewWorktreeDialog local={local} onClose={() => setNewWorktree(false)} />}

      {tabs.length > 0 && (
        // the border sits on the inner row, so the tabs' -mb-px overlap stays inside the scroll area
        <div ref={tabStrip} className="-mx-4 overflow-x-auto px-4">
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
            onPrune={() => setPruning("local")}
            onCommitMany={() => setCommitting(true)}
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
          <RepoActions
            remote={remote}
            now={now}
            pinnedIds={pinnedIds}
            onPin={onPinRun}
            onPinWorkflow={onPin}
            onRunWorkflow={onRunWorkflow && (() => onRunWorkflow(remote.slug))}
          />
        </div>
      )}

      {shown === "release" && local && (
        <div role="tabpanel">
          <RepoRelease
            repoKey={repoKey}
            now={now}
            verifiedVersion={resumeReleaseVersion}
            initialTag={params.releaseTag}
          />
        </div>
      )}

      {shown === "health" && (
        <div role="tabpanel">
          <RepoHealthPanel
            health={health}
            error={healthError}
            updating={healthUpdating}
            hidden={hidden}
            row={row}
            readOnly={readOnly}
          />
        </div>
      )}

      {shown === "insights" && (
        <div role="tabpanel">
          <Suspense fallback={<InsightsLoading />}>
            <InsightsTab key={repoKey} repoKey={repoKey} local={local} remote={onGitHub} params={params} now={now} />
          </Suspense>
        </div>
      )}

      {shown === "pulls" && remote && (
        <div role="tabpanel">
          <PullsTab
            rows={[row]}
            now={now}
            signedIn={signedIn}
            repo={remote.slug}
            aside={
              <GitHubLink
                href={`${remote.url}/pulls`}
                label="Pull requests on GitHub"
                size="icon"
                className="pointer-coarse:size-11"
              />
            }
          />
        </div>
      )}

      {shown === "issues" && remote && (
        <div role="tabpanel">
          <IssuesTab
            rows={[row]}
            now={now}
            signedIn={signedIn}
            repo={remote.slug}
            aside={
              <Button size="control" onClick={onNewIssue} title={`New issue${shortcutHint(newIssueKeys)}`}>
                <CirclePlus /> <span className={TOOLBAR_TEXT}>New issue</span>
              </Button>
            }
          />
        </div>
      )}
      {onGitHub && newPullPath && (
        <NewPullDialog
          path={newPullPath}
          resumeBranch={resumePullBranch}
          onClose={() => closeOverlay(repoHref(repoKey, { ...params, newPull: undefined }))}
        />
      )}
    </article>
  );
}

/**
 * One repo on its own page, in tabs: worktrees with their changes and commit form, the commit history,
 * pull requests, issues, Actions runs, the release draft and the health checks.
 */

import { useMutation } from "@tanstack/react-query";
import { CirclePlus, ExternalLink, Eye, EyeOff, GitBranchMinus, Pin, RefreshCw } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { canOpenPull, type RepoRow } from "../../shared/board.ts";
import { healthSummary } from "../../shared/health.ts";
import type { Pin as PinEntry, ShortcutAction } from "../../shared/types.ts";
import { ago, post, useConfig, useHealth } from "../api.ts";
import { issueHref, navigate, pullHref, type RepoParams, repoHref, searchHref } from "../route.ts";
import { shortcutHint, useShortcut } from "../shortcuts.ts";
import { tracked } from "../toast.ts";
import { Breadcrumbs } from "./Breadcrumbs.tsx";
import { NewPullDialog } from "./NewPullDialog.tsx";
import { PruneDialog } from "./PruneDialog.tsx";
import { RepoRelease } from "./ReleasesTab.tsx";
import { RepoActions } from "./RepoActions.tsx";
import { RepoCommits } from "./RepoCommits.tsx";
import { RepoHealthPanel } from "./RepoHealth.tsx";
import { Section } from "./Section.tsx";
import { ShortcutKey } from "./ShortcutKey.tsx";
import { CheckIcon, ChecksLink } from "./status.tsx";
import { WorktreeRow } from "./WorktreeRow.tsx";

const REVIEW_LABEL = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes requested",
  REVIEW_REQUIRED: "review required",
} as const;

type RepoTab = "worktrees" | "commits" | "pulls" | "issues" | "actions" | "release" | "health";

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
}) {
  const tab = params.tab as RepoTab | undefined;
  // each tab is an entry of its own in the history, so back returns to the previous tab
  const setTab = (name: RepoTab) => navigate(repoHref(repoKey, { tab: name }));
  const shortcuts = useConfig()?.shortcuts;
  const newIssueKeys = shortcuts?.newIssue ?? [];
  // a tab the repo does not have is ignored below, as when it is picked by other means
  useShortcut("repoWorktrees", () => setTab("worktrees"));
  useShortcut("repoCommits", () => setTab("commits"));
  useShortcut("repoPulls", () => setTab("pulls"));
  useShortcut("repoIssues", () => setTab("issues"));
  useShortcut("repoActions", () => setTab("actions"));
  useShortcut("repoRelease", () => setTab("release"));
  useShortcut("repoHealth", () => setTab("health"));
  const { health: allHealth, error: healthError } = useHealth();
  const health = allHealth?.get(repoKey);
  const fetchRemotes = useMutation({
    mutationFn: (path: string) => {
      const name = row?.name ?? path;
      return tracked(() => post("/api/git/fetch", { path }), `Fetching ${name}`, `Fetched ${name}`, { history: true });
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
          <Button variant="ghost" size="sm" onClick={onToggleHidden}>
            {hidden ? <Eye /> : <EyeOff />} {hidden ? "Show on board" : "Hide from board"}
          </Button>
        </div>
        {pruning && local && (
          // one worktree of each clone on this row names that clone; a row can hold several clones
          <PruneDialog
            paths={[...new Map(local.worktrees.map((worktree) => [worktree.clone ?? "", worktree.path])).values()]}
            onClose={() => setPruning(false)}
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
          <ul className="divide-y rounded-lg border">
            {local.worktrees.map((worktree) => (
              <WorktreeRow
                key={worktree.path}
                repo={local}
                worktree={worktree}
                onCreatePull={
                  canOpenPull(local, worktree, onGitHub)
                    ? () => navigate(repoHref(repoKey, { ...params, newPull: worktree.path }))
                    : undefined
                }
              />
            ))}
          </ul>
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
                <a className="text-xs text-muted-foreground hover:underline" href={searchHref("pulls", remote.slug)}>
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
                <a className="text-xs text-muted-foreground hover:underline" href={searchHref("issues", remote.slug)}>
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
          onClose={() => navigate(repoHref(repoKey, { ...params, newPull: undefined }), true)}
        />
      )}
    </article>
  );
}

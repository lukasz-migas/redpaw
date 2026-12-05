/** One repo on its own page: worktrees with their changes and commit form, Actions runs, pull requests and issues. */

import { useMutation } from "@tanstack/react-query";
import { ArrowLeft, CirclePlus, ExternalLink, Eye, EyeOff, Pin, RefreshCw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { RepoRow } from "../../shared/board.ts";
import type { Pin as PinEntry } from "../../shared/types.ts";
import { ago, post } from "../api.ts";
import { boardHref, pullHref } from "../route.ts";
import { ErrorText } from "./form.tsx";
import { ACTIONS_ID, RepoActions } from "./RepoActions.tsx";
import { Section } from "./Section.tsx";
import { CheckIcon } from "./status.tsx";
import { WorktreeRow } from "./WorktreeRow.tsx";

const REVIEW_LABEL = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes requested",
  REVIEW_REQUIRED: "review required",
} as const;

function AllOnGitHub({ href, shown, total }: { href: string; shown: number; total: number }) {
  if (total <= shown) return null;
  return (
    <a className="text-xs text-muted-foreground hover:underline" href={href} target="_blank" rel="noreferrer">
      all {total} on GitHub
    </a>
  );
}

export function RepoPage({
  row,
  hidden,
  now,
  onToggleHidden,
  onPin,
  onNewIssue,
  pinnedIds,
  onPinRun,
}: {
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
  const fetchRemotes = useMutation({ mutationFn: (path: string) => post("/api/git/fetch", { path }) });
  const back = (
    <a
      href={boardHref()}
      className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
    >
      <ArrowLeft className="size-3.5" /> Board
    </a>
  );
  if (!row) {
    return (
      <div className="space-y-3">
        {back}
        <p className="text-sm text-muted-foreground">This repository is not on the board.</p>
      </div>
    );
  }
  const { local, remote } = row;

  return (
    <article className="space-y-6">
      <header className="space-y-2">
        {back}
        <h1 className="flex items-center gap-2 text-lg font-semibold">
          <span className="truncate">
            <span className="font-normal text-muted-foreground">{row.owner}/</span>
            {row.name}
          </span>
          {remote && (
            <button
              type="button"
              title="Show recent Actions runs"
              className="inline-flex rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => document.getElementById(ACTIONS_ID)?.scrollIntoView({ behavior: "smooth" })}
            >
              <CheckIcon state={remote.defaultBranchChecks} />
            </button>
          )}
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
          {remote && !remote.error && (
            <>
              <Button variant="outline" size="sm" onClick={onNewIssue}>
                <CirclePlus /> New issue
              </Button>
              <Button variant="outline" size="sm" onClick={onPin}>
                <Pin /> Pin workflow
              </Button>
            </>
          )}
          <Button variant="ghost" size="sm" onClick={onToggleHidden}>
            {hidden ? <Eye /> : <EyeOff />} {hidden ? "Show on board" : "Hide from board"}
          </Button>
        </div>
        <ErrorText error={fetchRemotes.error} />
        {remote?.error && <p className="text-sm text-red-500">GitHub: {remote.error}</p>}
      </header>

      {local && (
        <Section title={`Worktrees ${local.worktrees.length}`}>
          {local.error && <p className="text-sm text-red-500">{local.error}</p>}
          <ul className="divide-y rounded-lg border">
            {local.worktrees.map((worktree) => (
              <WorktreeRow key={worktree.path} repo={local} worktree={worktree} />
            ))}
          </ul>
        </Section>
      )}

      {remote && !remote.error && <RepoActions remote={remote} now={now} pinnedIds={pinnedIds} onPin={onPinRun} />}

      {remote && !remote.error && (
        <div className="grid items-start gap-6 lg:grid-cols-2">
          <Section
            title={`Pull requests ${remote.pullCount}`}
            aside={<AllOnGitHub href={`${remote.url}/pulls`} shown={remote.pulls.length} total={remote.pullCount} />}
          >
            {remote.pulls.length === 0 ? (
              <p className="text-sm text-muted-foreground">No open pull requests.</p>
            ) : (
              <ul className="divide-y rounded-lg border">
                {remote.pulls.map((pull) => (
                  <li key={pull.number}>
                    <a
                      href={pullHref(remote.slug, pull.number)}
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

          <Section
            title={`Issues ${remote.issueCount}`}
            aside={<AllOnGitHub href={`${remote.url}/issues`} shown={remote.issues.length} total={remote.issueCount} />}
          >
            {remote.issues.length === 0 ? (
              <p className="text-sm text-muted-foreground">No open issues.</p>
            ) : (
              <ul className="divide-y rounded-lg border">
                {remote.issues.map((issue) => (
                  <li key={issue.number}>
                    <a
                      href={issue.url}
                      target="_blank"
                      rel="noreferrer"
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
    </article>
  );
}

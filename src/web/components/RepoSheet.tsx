/** Drill-down for one repo: every worktree, open pull requests and open issues. */

import { useMutation } from "@tanstack/react-query";
import { CirclePlus, ExternalLink, Eye, EyeOff, Pin, RefreshCw } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import type { RepoRow } from "../../shared/board.ts";
import { ago, post } from "../api.ts";
import { pullHref } from "../route.ts";
import { CommitDialog } from "./CommitDialog.tsx";
import { ErrorText } from "./form.tsx";
import { CheckIcon } from "./status.tsx";
import { WorktreeRow } from "./WorktreeRow.tsx";

function Section({ title, count, more, children }: { title: string; count?: number; more?: ReactNode; children: ReactNode }) {
  return (
    <section className="px-4">
      <h3 className="mb-1.5 flex items-baseline gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {title}
        {count !== undefined && <span className="tabular-nums text-muted-foreground/60">{count}</span>}
        {more && <span className="ml-auto normal-case tracking-normal">{more}</span>}
      </h3>
      {children}
    </section>
  );
}

const REVIEW_LABEL = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes requested",
  REVIEW_REQUIRED: "review required",
} as const;

export function RepoSheet({
  row,
  hidden,
  now,
  onClose,
  onToggleHidden,
  onPin,
  onNewIssue,
}: {
  row: RepoRow | null;
  hidden: boolean;
  now: number;
  onClose: () => void;
  onToggleHidden: () => void;
  onPin: () => void;
  onNewIssue: () => void;
}) {
  const { local, remote } = row ?? { local: null, remote: null };
  const [commitPath, setCommitPath] = useState<string | null>(null);
  const fetchRemotes = useMutation({ mutationFn: (path: string) => post("/api/git/fetch", { path }) });

  // a different repo starts without the previous one's dialog or error
  useEffect(() => {
    setCommitPath(null);
    fetchRemotes.reset();
  }, [row?.key]);

  return (
    <Sheet open={row !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="w-full gap-0 overflow-y-auto sm:max-w-xl">
        {row && (
          <>
            <SheetHeader>
              <SheetTitle className="flex items-center gap-2">
                <span className="truncate">
                  <span className="font-normal text-muted-foreground">{row.owner}/</span>
                  {row.name}
                </span>
                {remote && <CheckIcon state={remote.defaultBranchChecks} />}
              </SheetTitle>
              <SheetDescription className="truncate font-mono text-xs">
                {local?.path ?? "Not cloned on this machine"}
              </SheetDescription>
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
            </SheetHeader>

            <div className="space-y-6 pb-8">
              {remote?.error && <p className="px-4 text-sm text-red-500">GitHub: {remote.error}</p>}

              {local && (
                <Section title="Worktrees" count={local.worktrees.length}>
                  {local.error && <p className="text-sm text-red-500">{local.error}</p>}
                  <ul className="divide-y rounded-lg border">
                    {local.worktrees.map((worktree) => (
                      <WorktreeRow
                        key={worktree.path}
                        repo={local}
                        worktree={worktree}
                        onCommit={() => setCommitPath(worktree.path)}
                      />
                    ))}
                  </ul>
                </Section>
              )}

              {remote && !remote.error && (
                <>
                  <Section
                    title="Pull requests"
                    count={remote.pullCount}
                    more={
                      remote.pullCount > remote.pulls.length && (
                        <a className="text-xs hover:underline" href={`${remote.url}/pulls`} target="_blank" rel="noreferrer">
                          all on GitHub
                        </a>
                      )
                    }
                  >
                    {remote.pulls.length === 0 ? (
                      <p className="text-sm text-muted-foreground">No open pull requests.</p>
                    ) : (
                      <ul className="divide-y rounded-lg border">
                        {remote.pulls.map((pull) => (
                          <li key={pull.number}>
                            <a href={pullHref(remote.slug, pull.number)} className="block space-y-0.5 px-3 py-2 hover:bg-muted/50">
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
                    title="Issues"
                    count={remote.issueCount}
                    more={
                      remote.issueCount > remote.issues.length && (
                        <a className="text-xs hover:underline" href={`${remote.url}/issues`} target="_blank" rel="noreferrer">
                          all on GitHub
                        </a>
                      )
                    }
                  >
                    {remote.issues.length === 0 ? (
                      <p className="text-sm text-muted-foreground">No open issues.</p>
                    ) : (
                      <ul className="divide-y rounded-lg border">
                        {remote.issues.map((issue) => (
                          <li key={issue.number}>
                            <a href={issue.url} target="_blank" rel="noreferrer" className="block space-y-0.5 px-3 py-2 hover:bg-muted/50">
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
                </>
              )}
            </div>
          </>
        )}
      </SheetContent>
      <CommitDialog
        worktree={local?.worktrees.find((worktree) => worktree.path === commitPath) ?? null}
        canPush={Boolean(local?.origin)}
        onClose={() => setCommitPath(null)}
      />
    </Sheet>
  );
}

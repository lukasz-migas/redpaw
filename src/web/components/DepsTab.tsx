/**
 * Dependency updates (ADR 0022): the open Renovate and Dependabot pull requests of the board's
 * repos, grouped by the update they make, with each group's green ones merged, or its running ones
 * set to auto-merge, in one confirmed batch.
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CircleCheck, CircleX, Clock, ExternalLink, RefreshCw } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import type { RepoRow } from "../../shared/board.ts";
import { autoMergeable, type DepState, depState, mergeable } from "../../shared/depUpdates.ts";
import type { BulkEvent, BulkResult, DepGroup, DepPull } from "../../shared/types.ts";
import { ago, postLines, useConfig, useDepUpdates } from "../api.ts";
import { pullHref, runHref, runIdOf } from "../route.ts";
import { mergedPull, searchesChanged } from "../searchCache.ts";
import { errorMessage, finishSteps, showProgress, showToast, timeOfDay } from "../toast.ts";
import { ErrorText } from "./form.tsx";
import { ListLoading } from "./PageLoading.tsx";
import { type Tone, ToneIcon } from "./status.tsx";

const STATE: Record<DepState, { label: string; tone: Tone }> = {
  ready: { label: "green", tone: "ok" },
  pending: { label: "checks running", tone: "busy" },
  failing: { label: "failing", tone: "bad" },
  conflict: { label: "conflicts", tone: "bad" },
  draft: { label: "draft", tone: "off" },
};

/** What a batch does, in the words of its button, dialog and toast. */
const ACTION = {
  merge: {
    title: "Merge dependency updates",
    go: "Merge",
    busy: "Merging",
    explain:
      "Each one is approved (unless you already did) and merged with its repo's merge method, at the commit shown here. One that has moved, is no longer green, or that branch protection blocks is left open and reported.",
    done: (count: number) => `Merged ${count} dependency updates`,
  },
  "auto-merge": {
    title: "Turn on auto-merge",
    go: "Auto-merge",
    busy: "Turning on auto-merge",
    explain:
      "Each one is approved (unless you already did) and set to auto-merge with its repo's merge method. GitHub merges it once its checks pass and branch protection allows.",
    done: (count: number) => `Turned on auto-merge for ${count} dependency updates`,
  },
} as const;
type Action = keyof typeof ACTION;

/** A batch the user asked for and has not confirmed or closed yet. */
interface Batch {
  action: Action;
  group: DepGroup;
  pulls: DepPull[];
}

/** The updates of a group in words, such as "hono 4.13.24". */
function groupName(group: DepGroup): string {
  return group.to ? `${group.name} ${group.to}` : group.name;
}

/** How a group's pull requests stand, such as "7 repos: 6 green, 1 failing". */
export function groupCounts(group: DepGroup): string {
  const counts = new Map<DepState, number>();
  for (const pull of group.pulls) counts.set(depState(pull), (counts.get(depState(pull)) ?? 0) + 1);
  const repos = new Set(group.pulls.map((pull) => pull.slug.toLowerCase())).size;
  const parts = (Object.keys(STATE) as DepState[]).flatMap((state) =>
    counts.has(state) ? [`${counts.get(state)} ${STATE[state].label}`] : [],
  );
  return `${repos} ${repos === 1 ? "repo" : "repos"}: ${parts.join(", ")}`;
}

/** The open bot pull requests of the repos on the board, grouped, with the batch buttons of each group. */
export function DepsTab({ rows, now, signedIn }: { rows: RepoRow[]; now: number; signedIn: boolean }) {
  const slugs = useMemo(
    () => rows.flatMap((row) => (row.remote && !row.remote.isArchived && !row.remote.error ? [row.remote.slug] : [])),
    [rows],
  );
  const updates = useDepUpdates(slugs, signedIn);
  const [batch, setBatch] = useState<Batch | null>(null);

  if (!signedIn) return <Empty>Sign in to GitHub to see dependency updates</Empty>;
  if (slugs.length === 0) return <Empty>No repository on the board is on GitHub</Empty>;
  if (updates.isPending) return <ListLoading label="Loading dependency updates" />;

  const groups = updates.data?.groups ?? [];
  const total = groups.reduce((sum, group) => sum + group.pulls.length, 0);
  return (
    <section aria-label="Dependency updates" className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p className="text-sm text-muted-foreground">
          {!updates.data
            ? "Dependency updates could not be read."
            : total === 0
              ? "No open Renovate or Dependabot pull requests."
              : `${total} open ${total === 1 ? "pull request" : "pull requests"} from Renovate and Dependabot, in ${groups.length} ${groups.length === 1 ? "update" : "updates"}.`}
        </p>
        <Button
          size="xs"
          variant="ghost"
          className="ml-auto"
          disabled={updates.isFetching}
          onClick={() => void updates.refetch()}
        >
          <RefreshCw className={updates.isFetching ? "animate-spin" : undefined} />
          Refresh
        </Button>
      </div>
      <ErrorText error={updates.error} />
      {(updates.data?.leftOut ?? 0) > 0 && (
        <p className="text-xs text-muted-foreground">
          {updates.data?.leftOut} more matched in the repositories of these owners than one search reads, some perhaps
          in repositories not on the board; merge some and refresh to see the rest.
        </p>
      )}
      {groups.map((group) => (
        <GroupCard
          key={`${group.name}\n${group.to}`}
          group={group}
          now={now}
          onBatch={(action, pulls) => setBatch({ action, group, pulls })}
        />
      ))}
      <BatchDialog batch={batch} onClose={() => setBatch(null)} />
    </section>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">{children}</p>;
}

function GroupCard({
  group,
  now,
  onBatch,
}: {
  group: DepGroup;
  now: number;
  onBatch: (action: Action, pulls: DepPull[]) => void;
}) {
  const green = mergeable(group);
  const running = autoMergeable(group);
  return (
    <section aria-label={groupName(group)} className="overflow-hidden rounded-lg border bg-card">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b bg-muted/40 px-3 py-1.5">
        <h3 className="min-w-0 text-sm font-medium break-words">
          {group.name}
          {group.to && <span className="ml-1.5 font-normal text-muted-foreground tabular-nums">{group.to}</span>}
        </h3>
        <span className="text-xs text-muted-foreground">{groupCounts(group)}</span>
        <span className="ml-auto flex gap-1">
          {running.length > 0 && (
            <Button size="xs" variant="outline" onClick={() => onBatch("auto-merge", running)}>
              Auto-merge {running.length}
            </Button>
          )}
          <Button size="xs" disabled={green.length === 0} onClick={() => onBatch("merge", green)}>
            Merge {green.length} green
          </Button>
        </span>
      </header>
      <ul className="divide-y">
        {group.pulls.map((pull) => (
          <PullRow key={pull.url} pull={pull} now={now} />
        ))}
      </ul>
    </section>
  );
}

function PullRow({ pull, now }: { pull: DepPull; now: number }) {
  const state = STATE[depState(pull)];
  const runId = runIdOf(pull.failedCheckUrl);
  return (
    <li className="flex items-center gap-2 px-3 py-1.5 text-sm">
      <ToneIcon tone={state.tone} label={state.label} />
      <a href={pullHref(pull.slug, pull.number)} className="min-w-0 flex-1 hover:underline">
        <span className="block truncate">
          {pull.slug} <span className="text-muted-foreground">#{pull.number}</span>
        </span>
        <span className="block truncate text-xs text-muted-foreground">
          {pull.title}, by {pull.bot}, updated {ago(pull.updatedAt, now)} ago
        </span>
      </a>
      {pull.autoMerge && <Badge variant="outline">auto-merge on</Badge>}
      {depState(pull) !== "ready" && depState(pull) !== "pending" && (
        <span className="shrink-0 text-xs text-muted-foreground">{state.label}</span>
      )}
      {pull.failedCheckUrl &&
        (runId ? (
          <a href={runHref(pull.slug, runId)} className="shrink-0 text-xs hover:underline">
            Failed run
          </a>
        ) : (
          <a
            href={pull.failedCheckUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex shrink-0 items-center gap-1 text-xs hover:underline"
          >
            Failed check
            <ExternalLink className="size-3" />
          </a>
        ))}
    </li>
  );
}

/** Confirm a batch, then show what happened to each pull request, as "pull all" does. */
function BatchDialog({ batch, onClose }: { batch: Batch | null; onClose: () => void }) {
  const client = useQueryClient();
  const [results, setResults] = useState<BulkResult[]>([]);
  const deleteByDefault = useConfig()?.deleteBranchAfterMerge === true;
  const [deleteBranch, setDeleteBranch] = useState(deleteByDefault);
  const run = useMutation({
    mutationFn: async ({ batch: { action, pulls }, deleteBranch }: { batch: Batch; deleteBranch: boolean }) => {
      const text = ACTION[action];
      const done: BulkResult[] = [];
      let total: number | null = null;
      const toast = showProgress(text.busy, 0, null);
      try {
        await postLines<BulkEvent>(
          "/api/deps/merge",
          {
            action,
            pulls: pulls.map(({ slug, number, headSha }) => ({ slug, number, headSha })),
            ...(action === "merge" ? { deleteBranch } : {}),
          },
          (event) => {
            if ("total" in event) total = event.total;
            else {
              done.push(event.result);
              setResults([...done]);
            }
            showProgress(text.busy, done.length, total, toast);
          },
        );
      } catch (error) {
        showToast("error", errorMessage(error), toast);
        throw error;
      } finally {
        // the pull request pages and browser read GitHub apart from this tab
        for (const queryKey of [["deps"], ["pull"]]) void client.invalidateQueries({ queryKey });
        // the pull request browser shows the merged ones at once, as GitHub search sees them only later
        for (const { slug, number } of pulls) {
          const merged = action === "merge" && done.some((result) => result.ok && result.name === `${slug}#${number}`);
          if (merged) mergedPull(client, slug, number);
        }
        searchesChanged(client);
      }
      finishSteps(toast, done, text.done(done.length), total);
      return done;
    },
  });
  // opened again while a batch runs, the dialog shows that batch. Once no batch runs, a batch other
  // than the one run starts over, also one asked for while the last was running
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new batch or the end of a run starts over
  useEffect(() => {
    if (!batch || run.isPending || run.variables?.batch === batch) return;
    run.reset();
    setResults([]);
    setDeleteBranch(deleteByDefault);
  }, [batch, run.isPending, run.reset]);

  // while a batch runs, the dialog shows that batch, whatever was asked for since
  const shown = run.isPending || run.data ? (run.variables?.batch ?? batch) : batch;
  if (!shown) return null;
  const text = ACTION[shown.action];
  // queued ones wait for a GitHub rate limit to reset (ADR 0028); they have not failed
  const queued = results.filter((result) => !result.ok && result.queuedAt).length;
  const failed = results.filter((result) => !result.ok).length - queued;
  const outcome = new Map(results.map((result) => [result.name, result]));
  return (
    <Dialog open={batch !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {text.title}: {groupName(shown.group)}
          </DialogTitle>
          <DialogDescription>
            {run.data
              ? `${results.length - failed - queued} succeeded, ${queued ? `${queued} queued to retry, ` : ""}${failed} failed.`
              : text.explain}
          </DialogDescription>
        </DialogHeader>
        {run.isPending && <Progress value={results.length} max={shown.pulls.length} aria-label={text.busy} />}
        <ul className="max-h-80 divide-y overflow-y-auto rounded-lg border">
          {shown.pulls.map((pull) => {
            const name = `${pull.slug}#${pull.number}`;
            const result = outcome.get(name);
            return (
              <li key={name} className="flex items-start gap-2 px-3 py-1.5 text-sm">
                {result &&
                  (result.ok ? (
                    <CircleCheck aria-label="Succeeded" className="mt-0.5 size-4 shrink-0 text-ok" />
                  ) : result.queuedAt ? (
                    <Clock aria-label="Queued to retry" className="mt-0.5 size-4 shrink-0 text-warn" />
                  ) : (
                    <CircleX aria-label="Failed" className="mt-0.5 size-4 shrink-0 text-bad" />
                  ))}
                <span className="min-w-0 flex-1">
                  <span className="block truncate">
                    {pull.slug} <span className="text-muted-foreground">#{pull.number}</span>
                  </span>
                  <span className="block whitespace-pre-wrap break-words text-xs text-muted-foreground">
                    {result
                      ? result.queuedAt
                        ? `${result.message}; queued to retry at ${timeOfDay(result.queuedAt)}`
                        : result.message
                      : `${pull.mergeMethod ?? ""}`}
                  </span>
                </span>
              </li>
            );
          })}
        </ul>
        {shown.action === "merge" && (
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={deleteBranch}
              disabled={run.isPending || Boolean(run.data)}
              onChange={(event) => setDeleteBranch(event.target.checked)}
            />
            Delete each branch on GitHub after merging
          </label>
        )}
        <ErrorText error={run.error} />
        <DialogFooter>
          {run.data ? (
            <Button onClick={onClose}>Close</Button>
          ) : (
            <>
              <Button variant="outline" onClick={onClose}>
                {run.isPending ? "Run in background" : "Cancel"}
              </Button>
              <Button disabled={run.isPending || !batch} onClick={() => batch && run.mutate({ batch, deleteBranch })}>
                {run.isPending ? text.busy : `${text.go} ${shown.pulls.length}`}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

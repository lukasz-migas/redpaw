/**
 * Dependency updates (ADR 0022): the open Renovate and Dependabot pull requests of the board's
 * repos, grouped by the update they make, with each group's green ones merged, or its running ones
 * set to auto-merge, in one confirmed batch.
 */

import { ExternalLink, RefreshCw } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { RepoRow } from "../../shared/board.ts";
import { autoMergeable, type DepState, depState, mergeable } from "../../shared/depUpdates.ts";
import type { DepGroup, DepPull } from "../../shared/types.ts";
import { ago, useDepUpdates } from "../api.ts";
import { pullHref, runHref, runIdOf } from "../route.ts";
import { ErrorText } from "./form.tsx";
import { type MergeBatch, MergeBatchDialog } from "./MergeBatchDialog.tsx";
import { ListLoading } from "./PageLoading.tsx";
import { type Tone, ToneIcon } from "./status.tsx";

const STATE: Record<DepState, { label: string; tone: Tone }> = {
  ready: { label: "green", tone: "ok" },
  pending: { label: "checks running", tone: "busy" },
  failing: { label: "failing", tone: "bad" },
  conflict: { label: "conflicts", tone: "bad" },
  draft: { label: "draft", tone: "off" },
};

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
  const [batch, setBatch] = useState<MergeBatch | null>(null);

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
          onBatch={(action, pulls) =>
            setBatch({
              action,
              title: `${action === "merge" ? "Merge dependency updates" : "Turn on auto-merge"}: ${groupName(group)}`,
              pulls,
            })
          }
        />
      ))}
      <MergeBatchDialog batch={batch} onClose={() => setBatch(null)} />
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
  onBatch: (action: "merge" | "auto-merge", pulls: DepPull[]) => void;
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

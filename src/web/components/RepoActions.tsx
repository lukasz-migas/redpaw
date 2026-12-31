/** Recent GitHub Actions runs of one repo, with rerun, cancel and pin for each. */

import { useQueryClient } from "@tanstack/react-query";
import { Pin as PinIcon, Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import { pinId } from "../../shared/board.ts";
import type { Pin, RemoteRepo, RepoRun } from "../../shared/types.ts";
import { ago, repoRunsKey, useRepoRuns } from "../api.ts";
import { runHref } from "../route.ts";
import { ErrorText } from "./form.tsx";
import { GitHubLink } from "./GitHubLink.tsx";
import { ListLoading } from "./PageLoading.tsx";
import { ReadStatus } from "./ReadStatus.tsx";
import { RunButtons } from "./RunButtons.tsx";
import { Section } from "./Section.tsx";
import { runLabel, runTone, ToneIcon } from "./status.tsx";

/** Id of the element the repo page scrolls to from its checks icon. */
export const ACTIONS_ID = "repo-actions";

function RunRow({
  slug,
  run,
  now,
  pinned,
  onPin,
  onDone,
}: {
  slug: string;
  run: RepoRun;
  now: number;
  pinned: boolean;
  onPin: () => void;
  onDone: () => void;
}) {
  const tone = runTone(run);
  const took = run.status === "completed" ? `, took ${ago(run.createdAt, Date.parse(run.updatedAt))}` : "";
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 hover:bg-muted/30">
      <a href={runHref(slug, run.id)} data-row={run.url} className="flex min-w-0 flex-1 items-center gap-3">
        <ToneIcon tone={tone} label={runLabel(run)} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm">{run.title}</span>
          <span className="block truncate text-xs text-muted-foreground">
            {run.workflowName} #{run.runNumber}
            {run.branch && (
              <>
                {" "}
                on <span className="font-mono">{run.branch}</span>
              </>
            )}
            , {run.event}, {runLabel(run)} {ago(run.updatedAt, now)} ago{took}
          </span>
        </span>
      </a>
      <div className="flex items-start gap-1">
        {run.branch && (
          <Button
            variant="ghost"
            size="icon-xs"
            disabled={pinned}
            aria-label={pinned ? "Pinned" : `Pin ${run.workflowName} on ${run.branch}`}
            title={pinned ? "Already pinned" : `Pin ${run.workflowName} on ${run.branch}`}
            onClick={onPin}
          >
            <PinIcon className={pinned ? "fill-current" : undefined} />
          </Button>
        )}
        <RunButtons slug={slug} run={run} onDone={onDone} />
      </div>
    </li>
  );
}

export function RepoActions({
  remote,
  now,
  pinnedIds,
  onPin,
  onPinWorkflow,
  onRunWorkflow,
}: {
  remote: RemoteRepo;
  now: number;
  /** Ids of the pins in the config, to mark runs whose workflow and branch are pinned. */
  pinnedIds: Set<string>;
  onPin: (pin: Pin) => void;
  /** Open the pin picker for this repo, to pin any of its workflows. */
  onPinWorkflow: () => void;
  onRunWorkflow?: () => void;
}) {
  const client = useQueryClient();
  const runs = useRepoRuns(remote.slug);
  const refresh = () => void client.invalidateQueries({ queryKey: repoRunsKey(remote.slug) });
  return (
    <div id={ACTIONS_ID} className="scroll-mt-(--board-header-height)">
      <Section
        title="Actions"
        aside={
          <div className="flex flex-wrap items-center gap-1">
            {onRunWorkflow && !remote.isArchived && (
              <Button variant="outline" size="xs" onClick={onRunWorkflow}>
                <Play /> Run workflow
              </Button>
            )}
            <Button variant="outline" size="xs" onClick={onPinWorkflow}>
              <PinIcon /> Pin workflow
            </Button>
            <GitHubLink href={`${remote.url}/actions`} label="All runs on GitHub" size="icon-xs" />
          </div>
        }
      >
        <ReadStatus
          label="CI runs"
          at={runs.dataUpdatedAt ? new Date(runs.dataUpdatedAt).toISOString() : null}
          now={now}
          refreshing={runs.isFetching}
          cached={runs.dataUpdatedAt > 0 && runs.isStale}
          error={runs.error}
        />
        {runs.isLoading && <ListLoading label="Loading workflow runs" />}
        <ErrorText error={runs.error} className="text-sm" />
        {runs.data?.length === 0 && <p className="text-sm text-muted-foreground">No workflow runs yet.</p>}
        {runs.data && runs.data.length > 0 && (
          <ul className="divide-y rounded-lg border">
            {runs.data.map((run) => {
              const pin = run.branch
                ? {
                    id: pinId(remote.slug, run.workflowId, run.branch),
                    slug: remote.slug,
                    workflowId: run.workflowId,
                    workflowName: run.workflowName,
                    branch: run.branch,
                  }
                : null;
              return (
                <RunRow
                  key={run.id}
                  slug={remote.slug}
                  run={run}
                  now={now}
                  pinned={pin !== null && pinnedIds.has(pin.id)}
                  onPin={() => pin && onPin(pin)}
                  onDone={refresh}
                />
              );
            })}
          </ul>
        )}
      </Section>
    </div>
  );
}

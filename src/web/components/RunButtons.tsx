/** Cancel a run in flight, or run a finished one again (all jobs, or only the failed ones). */

import { useMutation } from "@tanstack/react-query";
import { Ban, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { RunAction, RunSummary } from "../../shared/types.ts";
import { post } from "../api.ts";
import { tracked } from "../toast.ts";
import { runTone } from "./status.tsx";

/** What each run action says in its toast, while it is sent and once GitHub took it. */
export const RUN_ACTION_TEXT: Record<RunAction, { busy: string; done: string }> = {
  cancel: { busy: "Cancelling", done: "Cancelled" },
  rerun: { busy: "Restarting", done: "Restarted" },
  "rerun-failed": { busy: "Restarting the failed jobs of", done: "Restarted the failed jobs of" },
};

/** Send a run action to GitHub, with its progress and outcome in a toast. */
export function runAction(slug: string, run: RunSummary, action: RunAction): Promise<unknown> {
  const name = `run #${run.runNumber} of ${slug}`;
  return tracked(
    () => post(`/api/runs/${action}`, { slug, runId: run.id }),
    `${RUN_ACTION_TEXT[action].busy} ${name}`,
    `${RUN_ACTION_TEXT[action].done} ${name}`,
    { history: true },
  );
}

export function RunButtons({
  slug,
  run,
  onDone,
}: {
  slug: string;
  run: RunSummary;
  /** Called after GitHub accepted the action, to read the run's new state. */
  onDone?: () => void;
}) {
  const act = useMutation({
    mutationFn: (action: RunAction) => runAction(slug, run, action),
    onSuccess: onDone,
  });
  const failed = runTone(run) === "bad";
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex gap-1">
        {run.status !== "completed" ? (
          <Button variant="outline" size="xs" disabled={act.isPending} onClick={() => act.mutate("cancel")}>
            <Ban /> Cancel
          </Button>
        ) : (
          <>
            {failed && (
              <Button variant="outline" size="xs" disabled={act.isPending} onClick={() => act.mutate("rerun-failed")}>
                <RotateCw /> Failed jobs
              </Button>
            )}
            <Button
              variant="outline"
              size="xs"
              disabled={act.isPending}
              title="Run every job of this run again"
              onClick={() => act.mutate("rerun")}
            >
              <RotateCw /> {failed ? "All jobs" : "Rerun"}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

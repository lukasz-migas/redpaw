/** Cancel a run in flight, or run a finished one again (all jobs, or only the failed ones). */

import { useMutation } from "@tanstack/react-query";
import { Ban, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { RunAction, RunSummary } from "../../shared/types.ts";
import { post } from "../api.ts";
import { ErrorText } from "./form.tsx";
import { runTone } from "./status.tsx";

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
    mutationFn: (action: RunAction) => post(`/api/runs/${action}`, { slug, runId: run.id }),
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
      <ErrorText error={act.error} />
    </div>
  );
}

/** Cancel a run in flight, or run a finished one again (all jobs, or only the failed ones). */

import { useMutation } from "@tanstack/react-query";
import { Ban, RotateCw } from "lucide-react";
import { type ReactElement, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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

/**
 * "Cancel run" while `run` is in flight, which asks before it stops the run: a cancelled run cannot
 * be resumed. The dialog keeps the run it was opened for, so a newer run taking its place (the
 * latest run of a pin) is not cancelled by mistake, and it stays open when the run finishes.
 */
export function CancelRunButton({
  slug,
  run,
  size,
  disabled,
  onConfirm,
}: {
  slug: string;
  /** The run as last read; the button shows only while it is not completed. */
  run: RunSummary;
  size: "xs" | "sm";
  disabled: boolean;
  /** Called once the user confirmed, with the run the dialog was opened for. */
  onConfirm: (target: RunSummary) => void;
}): ReactElement {
  const [target, setTarget] = useState<RunSummary | null>(null);
  // the run the dialog asks about has finished since it was opened
  const finished = target !== null && run.id === target.id && run.status === "completed";
  return (
    <>
      {run.status !== "completed" && (
        <Button variant="outline" size={size} disabled={disabled} onClick={() => setTarget(run)}>
          <Ban /> Cancel run
        </Button>
      )}
      <Dialog open={target !== null} onOpenChange={(open) => !open && setTarget(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Cancel run #{target?.runNumber}?</DialogTitle>
            <DialogDescription className="break-words">
              {finished
                ? `Run #${target.runNumber} has finished, so there is nothing to cancel.`
                : `${target?.title} in ${slug} stops, with the jobs still running. It cannot be resumed; rerun it to start again.`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setTarget(null)}>
              {finished ? "Close" : "Keep running"}
            </Button>
            <Button
              variant="destructive"
              disabled={finished}
              onClick={() => {
                if (target) onConfirm(target);
                setTarget(null);
              }}
            >
              Cancel run
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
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
    mutationFn: ({ action, target }: { action: RunAction; target: RunSummary }) => runAction(slug, target, action),
    onSuccess: onDone,
  });
  const failed = runTone(run) === "bad";
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex gap-1">
        {/* mounted for runs of any state, so its dialog stays open when the run finishes */}
        <CancelRunButton
          slug={slug}
          run={run}
          size="xs"
          disabled={act.isPending}
          onConfirm={(target) => act.mutate({ action: "cancel", target })}
        />
        {run.status === "completed" && (
          <>
            {failed && (
              <Button
                variant="outline"
                size="xs"
                disabled={act.isPending}
                onClick={() => act.mutate({ action: "rerun-failed", target: run })}
              >
                <RotateCw /> Failed jobs
              </Button>
            )}
            <Button
              variant="outline"
              size="xs"
              disabled={act.isPending}
              title="Run every job of this run again"
              onClick={() => act.mutate({ action: "rerun", target: run })}
            >
              <RotateCw /> {failed ? "All jobs" : "Rerun"}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

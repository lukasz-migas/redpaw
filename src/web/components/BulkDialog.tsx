/**
 * "Fetch all" and "pull all": confirm first, then show what happened in each repo. The dialog can
 * be closed while it runs; a toast keeps showing the progress and then the outcome.
 */

import { useMutation } from "@tanstack/react-query";
import { CircleCheck, CircleX } from "lucide-react";
import { useEffect, useState } from "react";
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
import type { BulkEvent, BulkResult } from "../../shared/types.ts";
import { postLines } from "../api.ts";
import { errorMessage, finishSteps, showProgress, showToast } from "../toast.ts";

const TEXT = {
  fetch: {
    title: (group: string | null) => (group ? `Fetch the repositories of ${group}` : "Fetch all repositories"),
    explain: (count: number) => `Runs git fetch in ${count} repositories. Nothing in your working folders changes.`,
    go: "Fetch all",
    busy: "Fetching",
    toast: (group: string | null) => (group ? `Fetching the repositories of ${group}` : "Fetching all repositories"),
    done: (count: number) => `Fetched ${count} repositories`,
  },
  pull: {
    title: (group: string | null) => (group ? `Pull the repositories of ${group}` : "Pull all repositories"),
    explain: (count: number) =>
      `Fetches ${count} repositories and fast-forwards every worktree that tracks a remote branch, and the default branch where no worktree has it checked out. A branch that cannot be fast-forwarded is left as it is and reported.`,
    go: "Pull all",
    busy: "Pulling",
    toast: (group: string | null) => (group ? `Pulling the repositories of ${group}` : "Pulling all repositories"),
    done: (count: number) => `Pulled ${count} repositories`,
  },
} as const;

export function BulkDialog({
  action,
  count,
  group = null,
  onClose,
}: {
  /** Which bulk action to run; null keeps the dialog closed. */
  action: "fetch" | "pull" | null;
  /** How many repos it covers, for the confirmation text. */
  count: number;
  /** The repo group it covers, by name; null for every repo not hidden. */
  group?: string | null;
  onClose: () => void;
}) {
  // outcomes so far, in the order they came, and how many are coming
  const [progress, setProgress] = useState<BulkResult[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const run = useMutation({
    mutationFn: async (name: "fetch" | "pull") => {
      const results: BulkResult[] = [];
      let size: number | null = null;
      const label = TEXT[name].toast(group);
      const toast = showProgress(label, 0, null);
      try {
        await postLines<BulkEvent>("/api/git/bulk", { action: name, group }, (event) => {
          if ("total" in event) {
            size = event.total;
            setTotal(size);
          } else {
            results.push(event.result);
            setProgress([...results]);
          }
          showProgress(label, results.length, size, toast);
        });
      } catch (error) {
        showToast("error", errorMessage(error), toast);
        throw error;
      }
      finishSteps(toast, results, TEXT[name].done(results.length), size);
      return results;
    },
  });
  // opened again while a run goes on, the dialog shows that run
  // biome-ignore lint/correctness/useExhaustiveDependencies: only opening starts over
  useEffect(() => {
    if (!action || run.isPending) return;
    run.reset();
    setProgress([]);
    setTotal(null);
  }, [action, run.reset]);

  // a run is labelled by its own action, even when the dialog was opened again for the other one
  const shown = run.variables ?? action ?? "fetch";
  const text = TEXT[shown];
  // the action asked for when another run holds the dialog; it starts once that run is done
  const waiting = action !== null && action !== shown ? action : null;
  const start = () => {
    if (!action) return;
    setProgress([]);
    setTotal(null);
    run.mutate(action);
  };
  // once done, failures first, since they are what needs reading; until then in the order they came,
  // so rows do not jump while being read
  const results = run.data ? [...run.data].sort((a, b) => Number(a.ok) - Number(b.ok)) : progress;
  const failed = results.filter((result) => !result.ok).length;

  return (
    <Dialog open={action !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{text.title(group)}</DialogTitle>
          <DialogDescription>
            {run.data ? `${results.length - failed} succeeded, ${failed} failed.` : text.explain(count)}
          </DialogDescription>
        </DialogHeader>

        {waiting && (
          <p className="text-xs text-muted-foreground">
            {run.isPending
              ? `${TEXT[waiting].go} can start once this ${shown} is done.`
              : `This ${shown} is done; ${TEXT[waiting].go} has not run yet.`}
          </p>
        )}
        {run.isPending && (
          <div className="space-y-1">
            <Progress value={progress.length} max={total || 1} aria-label={text.busy} />
            <p className="text-xs text-muted-foreground tabular-nums">
              {total === null ? "Starting" : `${progress.length} of ${total}`}
            </p>
          </div>
        )}
        {results.length > 0 && (
          <ul className="max-h-80 divide-y overflow-y-auto rounded-lg border">
            {results.map((result) => (
              <li key={`${result.path}:${result.name}`} className="flex items-start gap-2 px-3 py-1.5 text-sm">
                {result.ok ? (
                  <CircleCheck aria-label="Succeeded" className="mt-0.5 size-4 shrink-0 text-ok" />
                ) : (
                  <CircleX aria-label="Failed" className="mt-0.5 size-4 shrink-0 text-bad" />
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{result.name}</span>
                  <span className="block whitespace-pre-wrap break-words text-xs text-muted-foreground">
                    {result.message}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}

        <DialogFooter>
          {run.data && !waiting ? (
            <Button onClick={onClose}>Close</Button>
          ) : (
            <>
              <Button variant="outline" onClick={onClose}>
                {run.isPending ? "Run in background" : run.data ? "Close" : "Cancel"}
              </Button>
              <Button disabled={run.isPending || count === 0} onClick={start}>
                {run.isPending && !waiting ? text.busy : TEXT[action ?? shown].go}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

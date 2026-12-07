/** "Fetch all" and "pull all": confirm first, then show what happened in each repo. */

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
import { ErrorText } from "./form.tsx";

const TEXT = {
  fetch: {
    title: "Fetch all repositories",
    explain: (count: number) => `Runs git fetch in ${count} repositories. Nothing in your working folders changes.`,
    go: "Fetch all",
    busy: "Fetching",
  },
  pull: {
    title: "Pull all repositories",
    explain: (count: number) =>
      `Fetches ${count} repositories and fast-forwards every worktree that tracks a remote branch. A branch that cannot be fast-forwarded is left as it is and reported.`,
    go: "Pull all",
    busy: "Pulling",
  },
} as const;

export function BulkDialog({
  action,
  count,
  onClose,
}: {
  /** Which bulk action to run; null keeps the dialog closed. */
  action: "fetch" | "pull" | null;
  /** How many repos it covers, for the confirmation text. */
  count: number;
  onClose: () => void;
}) {
  // outcomes so far, in the order they came, and how many are coming
  const [progress, setProgress] = useState<BulkResult[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const run = useMutation({
    mutationFn: async (name: "fetch" | "pull") => {
      const results: BulkResult[] = [];
      await postLines<BulkEvent>("/api/git/bulk", { action: name }, (event) => {
        if ("total" in event) setTotal(event.total);
        else {
          results.push(event.result);
          setProgress([...results]);
        }
      });
      return results;
    },
  });
  useEffect(() => {
    if (!action) return;
    run.reset();
    setProgress([]);
    setTotal(null);
  }, [action, run.reset]);

  const text = TEXT[action ?? "fetch"];
  // once done, failures first, since they are what needs reading; until then in the order they came,
  // so rows do not jump while being read
  const results = run.data ? [...run.data].sort((a, b) => Number(a.ok) - Number(b.ok)) : progress;
  const failed = results.filter((result) => !result.ok).length;

  return (
    <Dialog open={action !== null} onOpenChange={(open) => !open && !run.isPending && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{text.title}</DialogTitle>
          <DialogDescription>
            {run.data ? `${results.length - failed} succeeded, ${failed} failed.` : text.explain(count)}
          </DialogDescription>
        </DialogHeader>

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
              <li key={result.path} className="flex items-start gap-2 px-3 py-1.5 text-sm">
                {result.ok ? (
                  <CircleCheck aria-label="Succeeded" className="mt-0.5 size-4 shrink-0 text-emerald-500" />
                ) : (
                  <CircleX aria-label="Failed" className="mt-0.5 size-4 shrink-0 text-red-500" />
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
        <ErrorText error={run.error} />

        <DialogFooter>
          {run.data ? (
            <Button onClick={onClose}>Close</Button>
          ) : (
            <>
              <Button variant="outline" disabled={run.isPending} onClick={onClose}>
                Cancel
              </Button>
              <Button disabled={run.isPending || count === 0} onClick={() => action && run.mutate(action)}>
                {run.isPending ? text.busy : text.go}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

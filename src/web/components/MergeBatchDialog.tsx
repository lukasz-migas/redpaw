/**
 * Several pull requests merged, or set to auto-merge, after one confirmation: a group of dependency
 * updates (ADR 0022), or those picked in the pull request list (ADR 0033).
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CircleCheck, CircleMinus, CircleX, Clock } from "lucide-react";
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
import {
  type BulkEvent,
  type BulkResult,
  type DepTarget,
  MERGE_BATCH_LIMIT,
  type MergeMethod,
} from "../../shared/types.ts";
import { postLines, useConfig } from "../api.ts";
import { mergedPull, searchesChanged } from "../searchCache.ts";
import { errorMessage, finishSteps, showProgress, showToast, timeOfDay } from "../toast.ts";
import { ErrorText } from "./form.tsx";

/** What a batch does, and the words of its button, dialog and toast. */
const ACTION = {
  merge: {
    path: "/api/deps/merge",
    merges: true,
    go: "Merge",
    busy: "Merging",
    explain:
      "Each one is approved (unless you already did) and merged with its repo's merge method, at the commit shown here. One that has moved, is no longer green, or that branch protection blocks is left open and reported.",
    done: (count: number) => `Merged ${count} dependency updates`,
  },
  "auto-merge": {
    path: "/api/deps/merge",
    merges: false,
    go: "Auto-merge",
    busy: "Turning on auto-merge",
    explain:
      "Each one is approved (unless you already did) and set to auto-merge with its repo's merge method. GitHub merges it once its checks pass and branch protection allows.",
    done: (count: number) => `Turned on auto-merge for ${count} dependency updates`,
  },
  picked: {
    path: "/api/pulls/merge",
    merges: true,
    go: "Merge",
    busy: "Merging",
    explain:
      "They are merged one after another, at the commits read just now. One that gets new commits, conflicts after an earlier merge, or that branch protection blocks is left open and reported. Those by Renovate and Dependabot are approved first, unless you already did; others are never approved for you.",
    done: (count: number) => `Merged ${count} ${count === 1 ? "pull request" : "pull requests"}`,
  },
} as const;

/** A pull request of a batch, with what its line says of it before the batch runs. */
export interface MergeBatchPull extends DepTarget {
  mergeMethod: MergeMethod | null;
  title?: string;
  /** The branch it goes into. */
  baseRef?: string;
}

/** A batch the user asked for and has not confirmed or closed yet. */
export interface MergeBatch {
  action: keyof typeof ACTION;
  title: string;
  pulls: MergeBatchPull[];
  /** Pull requests that were picked but are left out, and why. */
  skipped?: { slug: string; number: number; title: string; why: string }[];
}

/** Confirm a batch, then show what happened to each pull request, as "pull all" does. */
export function MergeBatchDialog({ batch, onClose }: { batch: MergeBatch | null; onClose: () => void }) {
  const client = useQueryClient();
  const [results, setResults] = useState<BulkResult[]>([]);
  const deleteByDefault = useConfig()?.deleteBranchAfterMerge === true;
  const [deleteBranch, setDeleteBranch] = useState(deleteByDefault);
  const run = useMutation({
    mutationFn: async ({ batch: { action, pulls }, deleteBranch }: { batch: MergeBatch; deleteBranch: boolean }) => {
      const text = ACTION[action];
      const done: BulkResult[] = [];
      const total = pulls.length;
      const toast = showProgress(text.busy, 0, total);
      try {
        // the server takes so many at a time; more go in further requests, one after another
        for (let start = 0; start < total; start += MERGE_BATCH_LIMIT) {
          const part = pulls.slice(start, start + MERGE_BATCH_LIMIT);
          await postLines<BulkEvent>(
            text.path,
            {
              ...(action === "picked" ? {} : { action }),
              pulls: part.map(({ slug, number, headSha }) => ({ slug, number, headSha })),
              ...(text.merges ? { deleteBranch } : {}),
            },
            (event) => {
              if ("total" in event) return;
              done.push(event.result);
              setResults([...done]);
              showProgress(text.busy, done.length, total, toast);
            },
          );
        }
      } catch (error) {
        showToast("error", errorMessage(error), toast);
        throw error;
      } finally {
        // the pull request pages and the Dependency updates tab read GitHub on their own
        for (const queryKey of [["deps"], ["pull"]]) void client.invalidateQueries({ queryKey });
        // the pull request browser shows the merged ones at once, as GitHub search sees them only later
        for (const { slug, number } of pulls) {
          const merged = text.merges && done.some((result) => result.ok && result.name === `${slug}#${number}`);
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
          <DialogTitle>{shown.title}</DialogTitle>
          <DialogDescription>
            {run.data
              ? `${results.length - failed - queued} succeeded, ${queued ? `${queued} queued to retry, ` : ""}${failed} failed.`
              : shown.pulls.length === 0
                ? "Try again once their checks have passed and any conflicts are resolved."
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
                    {pull.title ?? pull.slug} <span className="text-muted-foreground">#{pull.number}</span>
                  </span>
                  <span className="block whitespace-pre-wrap break-words text-xs text-muted-foreground">
                    {result
                      ? result.queuedAt
                        ? `${result.message}; queued to retry at ${timeOfDay(result.queuedAt)}`
                        : result.message
                      : [pull.title && `${pull.slug},`, pull.mergeMethod, pull.baseRef && `into ${pull.baseRef}`]
                          .filter(Boolean)
                          .join(" ")}
                  </span>
                </span>
              </li>
            );
          })}
          {shown.skipped?.map((pull) => (
            <li key={`${pull.slug}#${pull.number}`} className="flex items-start gap-2 px-3 py-1.5 text-sm">
              <CircleMinus aria-label="Left out" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 text-muted-foreground">
                <span className="block truncate">
                  {pull.title} #{pull.number}
                </span>
                <span className="block break-words text-xs">
                  {pull.slug}, left out: {pull.why}
                </span>
              </span>
            </li>
          ))}
        </ul>
        {text.merges && shown.pulls.length > 0 && (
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
              <Button
                disabled={run.isPending || !batch || shown.pulls.length === 0}
                onClick={() => batch && run.mutate({ batch, deleteBranch })}
              >
                {run.isPending ? text.busy : `${text.go} ${shown.pulls.length}`}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

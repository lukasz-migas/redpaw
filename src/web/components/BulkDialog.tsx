/** Preview and confirm a bulk sync, then show the outcome of each selected target. */

import { useMutation, useQuery } from "@tanstack/react-query";
import { CircleCheck, CircleMinus, CircleX } from "lucide-react";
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
import type { BulkEvent, BulkResult, BulkSyncPreview, BulkSyncTarget } from "../../shared/types.ts";
import { ago, post, postLines, useNow } from "../api.ts";
import { errorMessage, finishSteps, showProgress, showToast } from "../toast.ts";

interface SyncRequest {
  action: "fetch" | "pull";
  group: string | null;
  targets: BulkSyncTarget[];
}

const TEXT = {
  fetch: {
    label: "Fetch",
    explain: "Fetches all configured remotes of the selected clones.",
    busy: "Fetching",
    done: "Fetched",
  },
  pull: {
    label: "Pull",
    explain:
      "Fast-forwards selected worktrees and idle default branches using their upstreams. Counts use locally fetched refs.",
    busy: "Pulling",
    done: "Pulled",
  },
} as const;

function targetKey(target: BulkSyncTarget): string {
  return JSON.stringify([target.kind, target.clone, target.path]);
}

function ResultPath({ path, clone }: { path: string; clone: string }) {
  return (
    <>
      <span className="block break-all text-xs text-muted-foreground">{path}</span>
      {path !== clone && <span className="block break-all text-xs text-muted-foreground">Clone {clone}</span>}
    </>
  );
}

function SyncChoices({
  action,
  group,
  onClose,
  onStart,
}: {
  action: SyncRequest["action"];
  group: string | null;
  onClose: () => void;
  onStart: (request: SyncRequest) => void;
}) {
  const [selection, setSelection] = useState<Set<string> | null>(null);
  const now = useNow();
  const preview = useQuery({
    queryKey: ["bulk-sync-preview", action, group],
    queryFn: () => post<BulkSyncPreview[]>("/api/git/bulk/preview", { action, group }),
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const rows = preview.isFetching || preview.isError ? [] : (preview.data ?? []);
  const eligible = rows.filter((row) => row.skip === null);
  const chosen = selection ?? new Set(eligible.map((row) => targetKey(row.target)));
  const targets = eligible.filter((row) => chosen.has(targetKey(row.target))).map((row) => row.target);
  return (
    <>
      {preview.isFetching && (
        <p role="status" className="text-sm text-muted-foreground">
          Reading local refs…
        </p>
      )}
      {preview.isError && (
        <div className="flex items-center gap-3">
          <p role="alert" className="flex-1 text-sm text-bad">
            {errorMessage(preview.error)}
          </p>
          <Button variant="outline" onClick={() => void preview.refetch()}>
            Retry preview
          </Button>
        </div>
      )}
      {!preview.isFetching && !preview.isError && rows.length === 0 && (
        <p className="text-sm text-muted-foreground">
          There are no {action === "fetch" ? "clones" : "pull targets"} in this scope.
        </p>
      )}
      {rows.length > 0 && (
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span role="status" className="text-sm tabular-nums">
              {targets.length} selected{rows.length > eligible.length && ` · ${rows.length - eligible.length} skipped`}
            </span>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="ghost"
                disabled={targets.length === eligible.length}
                onClick={() => setSelection(null)}
              >
                Select all eligible
              </Button>
              <Button size="sm" variant="ghost" disabled={targets.length === 0} onClick={() => setSelection(new Set())}>
                Clear
              </Button>
            </div>
          </div>
          <ul className="max-h-[45dvh] divide-y overflow-y-auto rounded-lg border">
            {rows.map(({ target, name, upstream, ahead, behind, fetchedAt, stale, skip }) => {
              const key = targetKey(target);
              const { branch } = target;
              return (
                <li key={key}>
                  <label className="flex items-start gap-3 px-3 py-2.5">
                    <input
                      type="checkbox"
                      className="mt-1 size-4 shrink-0 accent-primary"
                      disabled={skip !== null}
                      checked={skip === null && chosen.has(key)}
                      onChange={(event) => {
                        const next = new Set(chosen);
                        if (event.target.checked) next.add(key);
                        else next.delete(key);
                        setSelection(next);
                      }}
                    />
                    <span className="min-w-0 flex-1 text-sm">
                      <span className="block font-medium">
                        {name}
                        {branch && ` · ${branch}`}
                        {target.kind === "default" && " (idle default)"}
                      </span>
                      <ResultPath path={target.path} clone={target.clone} />
                      {target.kind !== "clone" && upstream && (
                        <span className="block break-words text-xs text-muted-foreground">
                          Upstream {upstream}
                          {ahead !== null && behind !== null && ` · ${ahead} ahead · ${behind} behind`}
                        </span>
                      )}
                      <span className="block text-xs text-muted-foreground">
                        {fetchedAt ? (
                          <>
                            Last known fetch{" "}
                            <time dateTime={fetchedAt} title={new Date(fetchedAt).toLocaleString()}>
                              {ago(fetchedAt, now)} ago
                            </time>
                            {stale && " · may be stale"}
                          </>
                        ) : (
                          "Fetch time unknown"
                        )}
                      </span>
                      {skip && <span className="block text-xs text-muted-foreground">Skipped · {skip}</span>}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button disabled={targets.length === 0} onClick={() => onStart({ action, group, targets })}>
          {TEXT[action].label} {targets.length} selected
        </Button>
      </DialogFooter>
    </>
  );
}

function counts(results: BulkResult[]): string {
  return `${results.filter((result) => result.ok).length} succeeded, ${results.filter((result) => !result.ok && !result.skipped).length} failed, ${results.filter((result) => result.skipped).length} skipped.`;
}

export function BulkDialog({
  action,
  group = null,
  onClose,
}: {
  /** Which bulk action to run. Null keeps the dialog closed. */
  action: SyncRequest["action"] | null;
  /** The repo group by name. Null covers the visible board. */
  group?: string | null;
  onClose: () => void;
}) {
  const [progress, setProgress] = useState<BulkResult[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const run = useMutation({
    mutationFn: async (request: SyncRequest) => {
      const results: BulkResult[] = [];
      let size: number | null = null;
      const text = TEXT[request.action];
      const title = `${text.busy} ${request.targets.length} selected`;
      const toast = showProgress(title, 0, null);
      try {
        await postLines<BulkEvent>("/api/git/bulk", request, (event) => {
          if ("total" in event) {
            size = event.total;
            setTotal(size);
          } else {
            results.push(event.result);
            setProgress([...results]);
          }
          showProgress(title, results.length, size, toast);
        });
      } catch (error) {
        showToast("error", errorMessage(error), toast);
        throw error;
      }
      finishSteps(toast, results, `${text.done} ${results.length} targets`, size);
      return results;
    },
  });
  const reset = () => {
    run.reset();
    setProgress([]);
    setTotal(null);
  };
  // Reopening while a run is active shows its progress, with its original action and scope.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset only when the dialog or scope changes
  useEffect(() => {
    if (action && !run.isPending) reset();
  }, [action, group]);

  const shown = run.variables?.action ?? action ?? "fetch";
  const shownGroup = run.variables ? run.variables.group : group;
  const text = TEXT[shown];
  const results = run.data ? [...run.data].sort((a, b) => Number(a.ok) - Number(b.ok)) : progress;
  const running = run.variables !== undefined;

  return (
    <Dialog open={action !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {text.label} {shownGroup ? `repositories in ${shownGroup}` : "repositories"}
          </DialogTitle>
          <DialogDescription>{run.data ? counts(results) : text.explain}</DialogDescription>
        </DialogHeader>
        {!running && action && (
          <SyncChoices
            key={JSON.stringify([action, group])}
            action={action}
            group={group}
            onClose={onClose}
            onStart={run.mutate}
          />
        )}
        {run.isPending && (
          <div className="space-y-1">
            <Progress value={progress.length} max={total || 1} aria-label={text.busy} />
            <p className="text-xs text-muted-foreground tabular-nums">
              {total === null ? "Starting" : `${progress.length} of ${total}`}
            </p>
          </div>
        )}
        {run.isError && (
          <p role="alert" className="text-sm text-bad">
            {errorMessage(run.error)}
          </p>
        )}
        {results.length > 0 && (
          <ul className="max-h-[45dvh] divide-y overflow-y-auto rounded-lg border">
            {results.map((result) => (
              <li
                key={JSON.stringify([result.clone, result.path, result.name])}
                className="flex items-start gap-2 px-3 py-2 text-sm"
              >
                {result.ok ? (
                  <CircleCheck aria-label="Succeeded" className="mt-0.5 size-4 shrink-0 text-ok" />
                ) : result.skipped ? (
                  <CircleMinus aria-label="Skipped" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                ) : (
                  <CircleX aria-label="Failed" className="mt-0.5 size-4 shrink-0 text-bad" />
                )}
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">{result.name}</span>
                  <ResultPath path={result.path} clone={result.clone ?? result.path} />
                  <span className="block whitespace-pre-wrap break-words text-xs text-muted-foreground">
                    {result.skipped && "Skipped · "}
                    {result.message}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}
        {running && (
          <DialogFooter>
            <Button variant={run.isPending ? "outline" : "default"} onClick={onClose}>
              {run.isPending ? "Run in background" : "Close"}
            </Button>
            {!run.isPending && (run.isError || shown !== action || shownGroup !== group) && (
              <Button variant="outline" onClick={reset}>
                Back to selection
              </Button>
            )}
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

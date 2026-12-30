import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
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
  REMOTE_PRUNE_BATCH_LIMIT,
  type RemotePruneRequest,
  type RemoteRepo,
} from "../../shared/types.ts";
import { postLines, useRemotePruneCandidates } from "../api.ts";
import { errorMessage, finishSteps, showProgress, showToast } from "../toast.ts";
import { ErrorText } from "./form.tsx";
import { MergedBadge } from "./status.tsx";

/** Preview and delete selected merged branches on GitHub. */
export function RemotePruneDialog({ repo, onClose }: { repo: RemoteRepo; onClose: () => void }) {
  const { slug, url } = repo;
  const client = useQueryClient();
  const mutationKey = ["prune-remote-branches", slug];
  const running = useIsMutating({ mutationKey });
  const preview = useRemotePruneCandidates(slug, running === 0);
  const candidates = preview.data ?? [];
  const [selected, setSelected] = useState(new Map<string, string>());
  const [progress, setProgress] = useState(0);
  const picked = candidates.filter(({ branch, sha }) => selected.get(branch) === sha);
  const allPicked = picked.length === candidates.length;
  const prune = useMutation({
    mutationKey,
    mutationFn: async (items: RemotePruneRequest[]) => {
      const results: BulkResult[] = [];
      const label = `Deleting branches in ${slug}`;
      const toast = showProgress(label, 0, items.length);
      setProgress(0);
      try {
        for (let start = 0; start < items.length; start += REMOTE_PRUNE_BATCH_LIMIT) {
          const batch = items.slice(start, start + REMOTE_PRUNE_BATCH_LIMIT);
          await postLines<BulkEvent>("/api/repo/prune-branches", { slug, items: batch }, (event) => {
            if ("total" in event) return;
            results.push(event.result);
            setProgress(results.length);
            showProgress(label, results.length, items.length, toast);
          });
        }
      } catch (error) {
        showToast("error", errorMessage(error), toast, { history: true });
        throw error;
      }
      const count = results.filter((result) => result.ok).length;
      finishSteps(toast, results, `Deleted ${count} ${count === 1 ? "branch" : "branches"} in ${slug}`, items.length);
      return { count, failures: results.filter((result) => !result.ok), missing: items.length - results.length };
    },
    onSettled: () => {
      for (const queryKey of [
        ["remote-prune", slug],
        ["workflows", slug],
        ["pull", slug.toLowerCase()],
        ["pull-plan"],
        ["finished"],
      ]) {
        void client.invalidateQueries({ queryKey });
      }
    },
  });
  const busy = running > 0 || prune.isPending;
  const result = prune.data;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="break-all">Prune GitHub branches in {slug}</DialogTitle>
          <DialogDescription>
            Select branches whose current tip was merged into the default branch through a pull request. Redpaw deletes
            the selected branches from GitHub.
          </DialogDescription>
        </DialogHeader>
        {prune.isPending && (
          <div className="space-y-1">
            <Progress value={progress} max={prune.variables.length} aria-label="Deleting GitHub branches" />
            <p className="text-xs text-muted-foreground">
              {progress} of {prune.variables.length} checked
            </p>
          </div>
        )}
        {result ? (
          <div className="space-y-2 text-sm" role="status">
            <p>
              {result.count} deleted, {result.failures.length} failed.
            </p>
            {result.missing > 0 && <p>{result.missing} had no result. Reopen the preview to check their status.</p>}
            {result.failures.length > 0 && (
              <ul className="max-h-72 divide-y overflow-y-auto rounded-lg border">
                {result.failures.map(({ name, message }) => (
                  <li className="space-y-0.5 px-3 py-2" key={name}>
                    <p className="break-all font-mono">{name}</p>
                    <p className="break-words text-xs text-bad">{message}</p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : busy ? (
          !prune.isPending && (
            <p className="text-sm text-muted-foreground">Branch deletion is running in the background.</p>
          )
        ) : (
          <>
            {preview.isFetching && (
              <p role="status" className="text-sm text-muted-foreground">
                Checking GitHub branches
              </p>
            )}
            {preview.isSuccess && !preview.isFetching && candidates.length === 0 && (
              <p className="text-sm text-muted-foreground">No merged branches are eligible for deletion.</p>
            )}
            {!preview.isFetching && !preview.error && candidates.length > 0 && (
              <div className="space-y-2">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={allPicked}
                    onChange={() =>
                      setSelected(new Map(allPicked ? [] : candidates.map(({ branch, sha }) => [branch, sha])))
                    }
                  />
                  Select all ({picked.length} of {candidates.length} selected)
                </label>
                <ul className="max-h-80 divide-y overflow-y-auto rounded-lg border">
                  {candidates.map(({ branch, sha, base, pull }) => (
                    <li className="flex items-start gap-2 px-3 py-2 text-sm" key={branch}>
                      <label className="flex min-w-0 flex-1 items-start gap-2">
                        <input
                          type="checkbox"
                          className="mt-1"
                          checked={selected.get(branch) === sha}
                          onChange={(event) => {
                            const checked = event.currentTarget.checked;
                            setSelected((current) => {
                              const next = new Map(current);
                              if (checked) next.set(branch, sha);
                              else next.delete(branch);
                              return next;
                            });
                          }}
                        />
                        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="break-all font-mono">{branch}</span>
                          <MergedBadge candidate={{ base }} />
                        </span>
                      </label>
                      <a
                        className="shrink-0 text-muted-foreground hover:underline"
                        href={`${url}/pull/${pull}`}
                        target="_blank"
                        rel="noreferrer"
                        aria-label={`Merged pull request #${pull} on GitHub`}
                      >
                        #{pull}
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <ErrorText error={preview.error ?? prune.error} />
          </>
        )}
        <DialogFooter>
          <Button variant={result ? "default" : "outline"} onClick={onClose}>
            {result || (busy && !prune.isPending) ? "Close" : prune.isPending ? "Run in background" : "Cancel"}
          </Button>
          {!result && !busy && (
            <Button
              variant="destructive"
              disabled={preview.isFetching || Boolean(preview.error) || picked.length === 0}
              onClick={() => prune.mutate(picked.map(({ branch, sha }) => ({ branch, sha })))}
            >
              {picked.length > 0 ? `Delete ${picked.length} on GitHub` : "Delete on GitHub"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

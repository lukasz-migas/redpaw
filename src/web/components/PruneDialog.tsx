/**
 * Prune finished worktrees: branches whose work landed in the default branch, merged directly or
 * through a pull request, listed with check boxes. Removing one deletes its worktree folder and
 * the local branch; the branch on GitHub is left alone (ADR 0018). The dialog can be closed while
 * it runs; a toast keeps showing the progress and then the outcome.
 */

import { useIsMutating, useMutation } from "@tanstack/react-query";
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
import type { BulkEvent, BulkResult, PruneCandidate, PruneRequest } from "../../shared/types.ts";
import { ago, postLines, useNow, usePruneList } from "../api.ts";
import { forgetWorktreeDrafts } from "../drafts.ts";
import { errorMessage, finishSteps, showProgress, showToast } from "../toast.ts";
import { ErrorText } from "./form.tsx";
import { MergedBadge } from "./status.tsx";

/** Marks the prune mutation, so a dialog opened again sees one still running. */
const PRUNE_KEY = ["prune"];

const keyOf = (candidate: { clone: string; branch: string }) => `${candidate.clone}\0${candidate.branch}`;

/** The last part of a path, which is how a worktree folder is usually told apart. */
const folderName = (dir: string) => dir.split(/[\\/]/).filter(Boolean).at(-1) ?? dir;

export function CandidateRow({
  candidate,
  checked,
  disabled,
  now,
  onToggle,
}: {
  candidate: PruneCandidate;
  checked: boolean;
  disabled: boolean;
  now: number;
  onToggle: () => void;
}) {
  const blocked = candidate.changes > 0;
  return (
    <li>
      <label className="flex items-start gap-2 px-3 py-2 text-sm has-disabled:opacity-60">
        <input
          type="checkbox"
          className="mt-1"
          checked={checked && !blocked}
          disabled={disabled || blocked}
          onChange={onToggle}
        />
        <span className="min-w-0 flex-1 space-y-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate font-mono">{candidate.branch}</span>
            <MergedBadge candidate={candidate} />
          </span>
          <span className="block truncate text-xs text-muted-foreground">
            {candidate.worktree ? (
              <span title={candidate.worktree}>
                worktree {folderName(candidate.worktree)}
                {/* uncommitted files get a line of their own below */}
                {candidate.changes === 0 && ", clean"}
              </span>
            ) : (
              "no worktree"
            )}
            {" · "}
            last commit {ago(candidate.date, now)} ago
          </span>
          {blocked ? (
            <span className="block text-xs text-warn">
              {candidate.changes === 1 ? "1 uncommitted file" : `${candidate.changes} uncommitted files`}, so it stays
            </span>
          ) : (
            candidate.doubt && <span className="block text-xs text-warn">{candidate.doubt}</span>
          )}
        </span>
      </label>
    </li>
  );
}

export function PruneDialog({
  paths,
  onClose,
}: {
  /** A worktree of each clone to prune; null for every clone on the board that is not hidden. */
  paths: string[] | null;
  onClose: () => void;
}) {
  const list = usePruneList(paths);
  const now = useNow();
  const candidates = list.data?.candidates ?? [];
  const removable = candidates.filter((candidate) => candidate.changes === 0);
  // a removable branch starts checked, as it is known to have landed and to hold nothing
  // uncommitted, unless it may still be in use
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (list.data) {
      setChosen(new Set(list.data.candidates.filter((c) => c.changes === 0 && !c.doubt).map(keyOf)));
    }
  }, [list.data]);

  // outcomes so far, in the order they came, and how many are coming
  const [progress, setProgress] = useState<BulkResult[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const prune = useMutation({
    mutationKey: PRUNE_KEY,
    // goes on after the dialog closes, with its progress in a toast
    mutationFn: async (items: PruneRequest[]) => {
      const results: BulkResult[] = [];
      const toast = showProgress("Removing finished worktrees", 0, items.length);
      try {
        await postLines<BulkEvent>("/api/git/prune", { items }, (event) => {
          if ("total" in event) setTotal(event.total);
          else {
            // a result names the clone and branch; the drafts belong to the worktree it was in
            const { path: clone, name: branch, ok } = event.result;
            const gone = candidates.find((entry) => entry.clone === clone && entry.branch === branch)?.worktree;
            if (ok && gone) forgetWorktreeDrafts(gone);
            results.push(event.result);
            setProgress([...results]);
          }
          showProgress("Removing finished worktrees", results.length, items.length, toast);
        });
      } catch (error) {
        showToast("error", errorMessage(error), toast);
        throw error;
      }
      const removed = results.length;
      finishSteps(
        toast,
        results,
        `Removed ${removed} branch${removed === 1 ? "" : "es"} and their worktrees`,
        items.length,
      );
      return results;
    },
  });
  // a prune started before this dialog was opened again
  const elsewhere = useIsMutating({ mutationKey: PRUNE_KEY }) > (prune.isPending ? 1 : 0);
  const picked = removable.filter((candidate) => chosen.has(keyOf(candidate)));
  const toggle = (key: string) =>
    setChosen((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const allPicked = removable.length > 0 && picked.length === removable.length;

  const byRepo = new Map<string, PruneCandidate[]>();
  for (const candidate of candidates) byRepo.set(candidate.clone, [...(byRepo.get(candidate.clone) ?? []), candidate]);
  // once done, failures first, since they are what needs reading; until then in the order they came
  const results = prune.data
    ? [...prune.data].sort((a, b) => Number(a.ok) - Number(b.ok))
    : prune.isPending
      ? progress
      : null;
  const failed = results?.filter((result) => !result.ok).length ?? 0;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Prune finished worktrees</DialogTitle>
          <DialogDescription>
            {prune.data
              ? `${(results?.length ?? 0) - failed} removed, ${failed} failed.`
              : prune.isPending
                ? "Removing the chosen worktrees and branches, one at a time per clone."
                : "Branches whose work landed in the default branch, directly or through a merged pull request. Each one checked is removed with its worktree folder; the branch on GitHub stays."}
          </DialogDescription>
        </DialogHeader>

        {prune.isPending && (
          <div className="space-y-1">
            <Progress value={progress.length} max={total || 1} aria-label="Removing" />
            <p className="text-xs text-muted-foreground tabular-nums">
              {total === null ? "Starting" : `${progress.length} of ${total}`}
            </p>
          </div>
        )}
        {results ? (
          results.length > 0 && (
            <ul className="max-h-80 divide-y overflow-y-auto rounded-lg border">
              {results.map((result) => (
                <li
                  key={keyOf({ clone: result.path, branch: result.name })}
                  className="flex items-start gap-2 px-3 py-1.5 text-sm"
                >
                  {result.ok ? (
                    <CircleCheck aria-label="Removed" className="mt-0.5 size-4 shrink-0 text-ok" />
                  ) : (
                    <CircleX aria-label="Failed" className="mt-0.5 size-4 shrink-0 text-bad" />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-mono">{result.name}</span>
                    <span className="block whitespace-pre-wrap break-words text-xs text-muted-foreground">
                      {result.message}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          )
        ) : (
          <>
            {list.isLoading && <p className="text-sm text-muted-foreground">Checking branches</p>}
            {list.isSuccess && candidates.length === 0 && (
              <p className="text-sm text-muted-foreground">Nothing finished to prune.</p>
            )}
            {list.data?.warnings.map((warning) => (
              <p key={warning} className="text-xs text-warn">
                {warning}
              </p>
            ))}
            {candidates.length > 0 && (
              <div className="space-y-2">
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={allPicked}
                    disabled={removable.length === 0 || prune.isPending}
                    onChange={() => setChosen(new Set(allPicked ? [] : removable.map(keyOf)))}
                  />
                  {picked.length} of {removable.length} chosen
                </label>
                {[...byRepo.entries()].map(([clone, entries]) => (
                  <section key={clone} className="space-y-1">
                    {byRepo.size > 1 && (
                      <h3 className="truncate text-xs font-medium text-muted-foreground" title={clone}>
                        {entries[0]?.repo}
                      </h3>
                    )}
                    <ul className="divide-y rounded-lg border">
                      {entries.map((candidate) => (
                        <CandidateRow
                          key={keyOf(candidate)}
                          candidate={candidate}
                          checked={chosen.has(keyOf(candidate))}
                          disabled={prune.isPending}
                          now={now}
                          onToggle={() => toggle(keyOf(candidate))}
                        />
                      ))}
                    </ul>
                  </section>
                ))}
              </div>
            )}
          </>
        )}
        {elsewhere && (
          <p className="text-xs text-muted-foreground">
            Worktrees are still being removed; their progress is at the bottom right. Remove more once that is done.
          </p>
        )}
        <ErrorText error={list.error} />

        <DialogFooter>
          {prune.data ? (
            <Button onClick={onClose}>Close</Button>
          ) : (
            <>
              <Button variant="outline" onClick={onClose}>
                {prune.isPending ? "Run in background" : "Cancel"}
              </Button>
              <Button
                variant="destructive"
                disabled={prune.isPending || elsewhere || picked.length === 0}
                onClick={() => prune.mutate(picked.map(({ clone, branch, sha }) => ({ clone, branch, sha })))}
              >
                {prune.isPending ? "Removing" : `Remove ${picked.length}`}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

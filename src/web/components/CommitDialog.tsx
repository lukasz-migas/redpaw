/** Choose whole files of one worktree, write a message, commit, and optionally push. */

import { useMutation } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import type { FileChange, WorktreeState } from "../../shared/types.ts";
import { post, useChanges } from "../api.ts";
import { ErrorText, TEXTAREA } from "./form.tsx";

const KIND: Record<FileChange["kind"], { letter: string; className: string }> = {
  modified: { letter: "M", className: "text-amber-500" },
  added: { letter: "A", className: "text-emerald-500" },
  deleted: { letter: "D", className: "text-red-500" },
  renamed: { letter: "R", className: "text-sky-500" },
  untracked: { letter: "?", className: "text-emerald-500" },
  conflicted: { letter: "!", className: "text-red-500" },
};

export function CommitDialog({
  worktree,
  canPush,
  onClose,
}: {
  /** The worktree to commit in; null keeps the dialog closed. */
  worktree: WorktreeState | null;
  /** Whether the repo has a remote to push to. */
  canPush: boolean;
  onClose: () => void;
}) {
  const path = worktree?.path ?? null;
  const changes = useChanges(path);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState("");

  const save = useMutation({
    mutationFn: (push: boolean) =>
      post("/api/git/commit", {
        path,
        files: (changes.data ?? []).filter((file) => !excluded.has(file.path)).map((file) => file.path),
        message,
        push,
      }),
    onSuccess: onClose,
    // a failed push after a successful commit leaves fewer files to show
    onError: () => changes.refetch(),
  });

  // a fresh form each time the dialog opens
  useEffect(() => {
    setExcluded(new Set());
    setMessage("");
    save.reset();
  }, [path]);

  const files = changes.data ?? [];
  const selected = files.filter((file) => !excluded.has(file.path)).length;
  const conflicted = files.some((file) => file.kind === "conflicted");
  const ready = selected > 0 && message.trim() !== "" && !conflicted && !save.isPending;
  const toggle = (file: string) =>
    setExcluded((old) => {
      const next = new Set(old);
      if (!next.delete(file)) next.add(file);
      return next;
    });

  return (
    <Dialog open={worktree !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Commit to {worktree?.branch ?? "detached HEAD"}</DialogTitle>
          <DialogDescription className="truncate font-mono text-xs">{path}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          {changes.isLoading && <p className="text-sm text-muted-foreground">Reading changes</p>}
          <ErrorText error={changes.error} />
          {changes.data && files.length === 0 && (
            <p className="text-sm text-muted-foreground">Nothing to commit in this worktree.</p>
          )}
          {files.length > 0 && (
            <>
              <div className="flex items-baseline justify-between text-xs text-muted-foreground">
                <span>
                  {selected} of {files.length} files, committed whole
                </span>
                <button
                  type="button"
                  className="hover:underline"
                  onClick={() =>
                    setExcluded(selected === files.length ? new Set(files.map((file) => file.path)) : new Set())
                  }
                >
                  {selected === files.length ? "Select none" : "Select all"}
                </button>
              </div>
              <ul className="max-h-56 divide-y overflow-y-auto rounded-lg border">
                {files.map((file) => (
                  <li key={file.path}>
                    <label className="flex cursor-pointer items-center gap-2 px-2 py-1 hover:bg-muted/50">
                      <input
                        type="checkbox"
                        checked={!excluded.has(file.path)}
                        disabled={file.kind === "conflicted"}
                        onChange={() => toggle(file.path)}
                      />
                      <span
                        title={file.kind}
                        aria-label={file.kind}
                        className={cn("w-3 text-center font-mono text-xs", KIND[file.kind].className)}
                      >
                        {KIND[file.kind].letter}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-mono text-xs" title={file.path}>
                        {file.from && <span className="text-muted-foreground">{file.from} to </span>}
                        {file.path}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
              {conflicted && (
                <p className="text-xs text-red-500">
                  This worktree has conflicts. Resolve them in your editor before committing.
                </p>
              )}
              <textarea
                className={TEXTAREA}
                value={message}
                onChange={(event) => setMessage(event.target.value)}
                placeholder="Commit message"
                aria-label="Commit message"
                autoFocus
              />
            </>
          )}
          <ErrorText error={save.error} />
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          {canPush && worktree?.branch && (
            <Button variant="outline" disabled={!ready} onClick={() => save.mutate(true)}>
              Commit and push
            </Button>
          )}
          <Button disabled={!ready} onClick={() => save.mutate(false)}>
            {save.isPending ? "Committing" : "Commit"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

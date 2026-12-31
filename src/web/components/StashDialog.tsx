import { useMutation, useQueryClient } from "@tanstack/react-query";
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
import type { StashApplyResult, StashEntry, StashFile, StashTarget } from "../../shared/types.ts";
import { post, useStashDiff, useStashPreview } from "../api.ts";
import { useDiffStyle } from "./Diff.tsx";
import { ErrorText, Field, SELECT } from "./form.tsx";
import { KIND, PatchView } from "./WorktreeChanges.tsx";

function targetLabel(target: StashTarget): string {
  return target.branch ?? (target.head ? `Detached HEAD ${target.head.slice(0, 7)}` : "Unavailable");
}

function targetStatus(target: StashTarget): string {
  return (
    target.unavailable ??
    (target.changed + target.untracked + target.conflicted === 0
      ? "Clean"
      : `${target.changed} changed, ${target.untracked} untracked, ${target.conflicted} conflicted`)
  );
}

function ApplyResult({ result }: { result: StashApplyResult }) {
  const conflicts = result.files.filter((file) => file.kind === "conflicted").length;
  return (
    <div className="space-y-2">
      <p role="status" className={conflicts > 0 || result.error ? "font-medium text-bad" : "font-medium text-ok"}>
        {conflicts > 0
          ? `Apply left ${conflicts} conflicted ${conflicts === 1 ? "file" : "files"}`
          : result.error
            ? "Git could not apply the stash cleanly"
            : "Stash applied"}
      </p>
      <p className="wrap-anywhere font-mono text-xs">{result.path}</p>
      <ErrorText error={result.error} />
      {result.statusError && <ErrorText error={`Could not read the target status: ${result.statusError}`} />}
      {result.files.length > 0 && (
        <ul aria-label="Affected files" className="max-h-56 divide-y overflow-auto rounded-md border">
          {result.files.map((file) => (
            <li key={`${file.kind}:${file.path}`} className="wrap-anywhere px-2 py-1 font-mono text-xs">
              <span className={KIND[file.kind].className}>{file.kind}</span> {file.from && `${file.from} → `}
              {file.path}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Inspect a stash and recover it into a clean worktree of the same clone. */
export function StashDialog({
  clone,
  stash,
  onClose,
  onFocusReturn,
}: {
  clone: string;
  stash: StashEntry;
  onClose: () => void;
  onFocusReturn: () => void;
}) {
  const { oid } = stash;
  const client = useQueryClient();
  const preview = useStashPreview(clone, oid);
  const [selectedFile, setFile] = useState<StashFile | null>(null);
  const [selectedPath, setPath] = useState("");
  const [diffStyle] = useDiffStyle();
  const files = preview.data?.files ?? [];
  const file = files.find((entry) => entry.path === selectedFile?.path && entry.kind === selectedFile.kind) ?? files[0];
  const diff = useStashDiff(clone, oid, file?.path ?? null, file?.kind === "untracked");
  const targets = preview.data?.targets ?? [];
  const target = targets.find(({ path }) => path === selectedPath);
  const apply = useMutation({
    mutationFn: ({ path, head, branch }: StashTarget) =>
      post<StashApplyResult>("/api/git/stash-apply", { clone, oid, path, head, branch }),
    onSettled: (_result, _error, { path }) => {
      void client.invalidateQueries({ queryKey: ["forgotten"] });
      void client.invalidateQueries({ queryKey: ["changes", path] });
    },
  });

  return (
    <Dialog open onOpenChange={(open) => !open && !apply.isPending && onClose()}>
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto sm:max-w-4xl"
        showCloseButton={!apply.isPending}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onFocusReturn();
        }}
      >
        <DialogHeader>
          <DialogTitle>Recover {preview.data?.stash.name ?? stash.name}</DialogTitle>
          <DialogDescription className="wrap-anywhere pr-6">
            {stash.message}
            <span className="mt-1 block font-mono text-xs">{clone}</span>
            <span className="mt-1 block font-mono text-xs">{oid}</span>
          </DialogDescription>
        </DialogHeader>
        {apply.data ? (
          <ApplyResult result={apply.data} />
        ) : (
          <>
            {preview.isLoading && (
              <p role="status" className="text-muted-foreground">
                Reading stash and worktrees
              </p>
            )}
            <ErrorText error={preview.error} />
            {preview.data && (
              <>
                {files.length > 0 ? (
                  <ul aria-label="Stashed files" className="max-h-40 divide-y overflow-auto rounded-md border">
                    {files.map((entry) => (
                      <li key={`${entry.kind}:${entry.path}`}>
                        <button
                          type="button"
                          aria-pressed={file === entry}
                          className="w-full wrap-anywhere px-2 py-1.5 text-left font-mono text-xs hover:bg-accent/60 aria-pressed:bg-accent"
                          onClick={() => setFile(entry)}
                        >
                          <span className={KIND[entry.kind].className}>{entry.kind}</span>{" "}
                          {entry.from && `${entry.from} → `}
                          {entry.path}
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-muted-foreground">No file changes to display.</p>
                )}
                {file && (
                  <div className="min-w-0 overflow-hidden rounded-md border">
                    {diff.isLoading && (
                      <p role="status" className="p-3 text-muted-foreground">
                        Reading diff
                      </p>
                    )}
                    <ErrorText error={diff.error} className="p-3" />
                    {diff.data?.tooLarge && (
                      <p className="p-3 text-muted-foreground">This diff exceeds the 256 KiB preview limit.</p>
                    )}
                    {diff.data &&
                      !diff.data.tooLarge &&
                      (diff.data.patch && !/^@@ /m.test(diff.data.patch) ? (
                        <pre className="overflow-x-auto p-3 text-xs">{diff.data.patch}</pre>
                      ) : (
                        <PatchView
                          key={`${file.kind}:${file.path}`}
                          patch={diff.data.patch}
                          name={file.path}
                          diffStyle={diffStyle}
                        />
                      ))}
                  </div>
                )}
                {targets.length > 0 ? (
                  <Field label="Target worktree">
                    <select
                      className={SELECT}
                      value={selectedPath}
                      onChange={(event) => setPath(event.target.value)}
                      disabled={apply.isPending}
                    >
                      <option value="">Choose a worktree in this clone</option>
                      {targets.map((entry) => (
                        <option key={entry.path} value={entry.path}>
                          {targetLabel(entry)} · {entry.path} · {targetStatus(entry)}
                        </option>
                      ))}
                    </select>
                  </Field>
                ) : (
                  <p className="text-muted-foreground">This clone has no worktrees to apply to.</p>
                )}
                {target && (
                  <p className="wrap-anywhere text-xs text-muted-foreground">
                    <span className="block font-mono">{target.path}</span>
                    {targetLabel(target)} · {targetStatus(target)}
                  </p>
                )}
              </>
            )}
            <ErrorText error={apply.error} history />
          </>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={apply.isPending} onClick={onClose}>
            {apply.data ? "Close" : "Cancel"}
          </Button>
          {!apply.data && (
            <Button
              disabled={
                !target?.head ||
                Boolean(target.unavailable) ||
                target.changed + target.untracked + target.conflicted > 0 ||
                preview.isFetching ||
                preview.isError ||
                apply.isPending
              }
              onClick={() => target && apply.mutate(target)}
            >
              {apply.isPending ? "Applying stash" : "Apply and keep stash"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

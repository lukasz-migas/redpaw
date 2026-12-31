import { useMutation } from "@tanstack/react-query";
import { Code } from "lucide-react";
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
import { Input } from "@/components/ui/input";
import { worktreeClonePaths } from "../../shared/board.ts";
import type { FollowUpPlan, FollowUpRequest, FollowUpResult } from "../../shared/pullFollowUp.ts";
import type { LocalRepo, PullDetail } from "../../shared/types.ts";
import { post, useBackportCommits, usePullBases } from "../api.ts";
import { tracked } from "../toast.ts";
import { ErrorText, Field, OpenWorktreeTerminal, SELECT } from "./form.tsx";
import { NewPullDialog } from "./NewPullDialog.tsx";
import { CommitFileDiff } from "./RepoCommits.tsx";

function FollowUpWorktree({ result, kind }: { result: FollowUpResult; kind: FollowUpRequest["kind"] }) {
  const editor = useMutation({
    mutationFn: () =>
      tracked(
        () => post("/api/open", { path: result.path, target: "editor", files: result.conflicts }),
        "Opening the follow-up worktree",
        "Opened the follow-up worktree",
      ),
  });
  const command = kind === "revert" ? "git revert" : "git cherry-pick";
  return (
    <div className="space-y-3 text-sm">
      <p className="font-mono break-all">{result.path}</p>
      {result.status !== "ready" && (
        <>
          <p>
            {result.status === "conflict"
              ? "Git stopped with conflicts."
              : "Inspect the reported problem in this worktree."}{" "}
            For an in-progress operation, run <code>{command} --continue</code> to resume or{" "}
            <code>{command} --abort</code> to undo it.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={editor.isPending}
              onClick={() => editor.mutate()}
            >
              <Code /> Open editor
            </Button>
            <OpenWorktreeTerminal path={result.path} />
          </div>
          <ErrorText error={result.error} />
        </>
      )}
      {result.files.length > 0 && (
        <div>
          <h3 className="font-medium">Affected files</h3>
          <ul className="mt-1 list-disc space-y-1 pl-5">
            {result.files.map((file) => (
              <li className="break-all" key={file}>
                <code>{file}</code>
                {result.conflicts.includes(file) && <span className="ml-2 text-bad">Conflict</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** Review and prepare a revert or an ordered backport in a separate worktree. */
export function PullFollowUpDialog({
  kind,
  pull,
  local,
  onClose,
}: {
  kind: FollowUpRequest["kind"];
  pull: PullDetail;
  local: LocalRepo;
  onClose: () => void;
}) {
  const revert = kind === "revert";
  const label = revert ? "Revert" : "Backport";
  const clones = worktreeClonePaths(local);
  const [path, setPath] = useState(clones[0] ?? "");
  const [target, setTarget] = useState(revert ? pull.baseRef : "");
  const [branch, setBranch] = useState(`${kind}-pr-${pull.number}`);
  const [commits, setCommits] = useState<string[]>([]);
  const [composing, setComposing] = useState(false);
  const [openFile, setOpenFile] = useState<{ sha: string; path: string } | null>(null);
  const bases = usePullBases(revert ? null : pull.slug);
  const source = useBackportCommits(pull.slug, pull.number, !revert);
  const request = {
    slug: pull.slug,
    number: pull.number,
    kind,
    path,
    target,
    branch: branch.trim(),
    headSha: pull.headSha,
    commits,
  };
  const preview = useMutation({
    mutationFn: () => post<FollowUpPlan>("/api/pull/follow-up/preview", request),
  });
  const prepare = useMutation({
    mutationFn: (confirmation: string) =>
      post<FollowUpResult>("/api/pull/follow-up/prepare", { ...request, confirmation }),
  });
  const cloneAvailable = clones.includes(path);
  const plan = cloneAvailable ? preview.data : undefined;
  const result = prepare.data;
  const pending = preview.isPending || prepare.isPending;
  const sourceMoved = source.data !== undefined && source.data.headSha !== pull.headSha;
  const canPreview = cloneAvailable && request.branch && target && (revert || (commits.length > 0 && !sourceMoved));
  const reset = () => {
    preview.reset();
    prepare.reset();
    setOpenFile(null);
  };

  if (composing && result?.status === "ready") {
    return (
      <NewPullDialog
        path={result.path}
        onClose={() => setComposing(false)}
        followUp={{
          target: pull.slug,
          base: target,
          branch: request.branch,
          title: `${label} #${pull.number} (${pull.title})`,
          reference: `${revert ? "Reverts" : "Backports selected commits from"} [#${pull.number}](${pull.url}).`,
        }}
      />
    );
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !prepare.isPending && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl" showCloseButton={!prepare.isPending}>
        <DialogHeader>
          <DialogTitle>
            {label} pull request #{pull.number}
          </DialogTitle>
          <DialogDescription>
            {result
              ? result.status === "ready"
                ? `Prepared ${request.branch} for ${target}.`
                : `The worktree for ${request.branch} is available for recovery.`
              : revert
                ? "Review the change that landed in the original base, then reverse it in a new worktree."
                : "Choose a maintenance branch and the commits to apply in a new worktree."}
          </DialogDescription>
        </DialogHeader>
        {result ? (
          <FollowUpWorktree result={result} kind={kind} />
        ) : (
          <div className="min-w-0 space-y-4">
            <fieldset className="space-y-3" disabled={pending}>
              <Field label="Clone">
                <select
                  className={SELECT}
                  value={cloneAvailable ? path : ""}
                  onChange={(event) => {
                    reset();
                    setPath(event.target.value);
                  }}
                >
                  {!cloneAvailable && (
                    <option value="" disabled>
                      Choose another clone
                    </option>
                  )}
                  {clones.map((clone) => (
                    <option key={clone} value={clone}>
                      {clone}
                    </option>
                  ))}
                </select>
              </Field>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={revert ? "Original base" : "Target branch"}>
                  {revert ? (
                    <Input value={target} readOnly />
                  ) : (
                    <select
                      className={SELECT}
                      value={target}
                      onChange={(event) => {
                        reset();
                        setTarget(event.target.value);
                      }}
                    >
                      <option value="">{bases.isPending ? "Reading branches…" : "Choose a branch"}</option>
                      {bases.data?.branches.map((base) => (
                        <option key={base} value={base}>
                          {base}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>
                <Field label="New branch">
                  <Input
                    value={branch}
                    onChange={(event) => {
                      reset();
                      setBranch(event.target.value);
                    }}
                  />
                </Field>
              </div>
              {!revert && (
                <fieldset className="space-y-1">
                  <legend className="text-xs font-medium text-muted-foreground">Commits to backport</legend>
                  {source.isPending && <p className="text-sm text-muted-foreground">Reading pull request commits…</p>}
                  <p className="text-xs text-muted-foreground">Selected commits are applied in the order shown.</p>
                  <div className="max-h-56 space-y-1 overflow-y-auto">
                    {source.data?.commits.map(({ sha, subject }) => (
                      <label className="flex items-start gap-2 text-sm" key={sha}>
                        <input
                          type="checkbox"
                          className="mt-1"
                          checked={commits.includes(sha)}
                          disabled={sourceMoved}
                          onChange={(event) => {
                            reset();
                            setCommits(
                              event.target.checked ? [...commits, sha] : commits.filter((item) => item !== sha),
                            );
                          }}
                        />
                        <span className="min-w-0 wrap-anywhere">
                          <code className="mr-2">{sha.slice(0, 8)}</code>
                          {subject}
                        </span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}
            </fieldset>
            {sourceMoved && (
              <p role="alert" className="text-sm text-bad">
                The pull request head changed. Reload the page.
              </p>
            )}
            <ErrorText error={bases.error ?? source.error ?? preview.error} />
            <ErrorText error={prepare.error} history />
            {(sourceMoved || source.error || preview.error || prepare.error) && (
              <a className="text-sm underline" href={pull.url} target="_blank" rel="noreferrer">
                Review the original pull request on GitHub
              </a>
            )}
            {plan && (
              <div className="space-y-3 rounded-lg border p-3 text-sm">
                <dl className="space-y-2">
                  <div>
                    <dt className="text-xs text-muted-foreground">Target ref and commit</dt>
                    <dd className="space-x-2 font-mono break-all">
                      {plan.ref} <span>{plan.targetSha}</span>
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">New worktree</dt>
                    <dd className="font-mono break-all">{plan.path}</dd>
                  </div>
                </dl>
                <h3 className="font-medium">
                  {revert ? "Original change to reverse" : "Commits in application order"}
                </h3>
                <ol className="space-y-3">
                  {plan.changes.map((change) => (
                    <li key={change.sha} className="space-y-1">
                      <p className="wrap-anywhere">{change.subject}</p>
                      <p className="break-all font-mono text-xs text-muted-foreground">
                        {change.before} to {change.sha}
                      </p>
                      <ul className="space-y-1">
                        {change.files.map((file) => {
                          const opened = openFile?.sha === change.sha && openFile.path === file.path;
                          return (
                            <li key={file.path} className="min-w-0">
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-auto max-w-full justify-start text-left whitespace-normal"
                                aria-expanded={opened}
                                onClick={() => setOpenFile(opened ? null : { sha: change.sha, path: file.path })}
                              >
                                <span className="break-all font-mono">
                                  {file.from ? `${file.from} → ` : ""}
                                  {file.path}
                                </span>
                              </Button>
                              {opened && (
                                <CommitFileDiff
                                  path={path}
                                  sha={change.sha}
                                  base={change.before}
                                  file={file}
                                  diffStyle="unified"
                                />
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    </li>
                  ))}
                </ol>
              </div>
            )}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={prepare.isPending}>
            {result ? "Close" : "Cancel"}
          </Button>
          {result?.status === "ready" && <Button onClick={() => setComposing(true)}>Compose pull request</Button>}
          {!result && (
            <>
              <Button
                variant={plan ? "outline" : "default"}
                disabled={!canPreview || pending}
                onClick={() => {
                  reset();
                  preview.mutate();
                }}
              >
                {preview.isPending ? "Reading preview…" : plan ? "Refresh preview" : "Preview change"}
              </Button>
              {plan && (
                <Button
                  disabled={pending || prepare.isError || sourceMoved}
                  onClick={() => prepare.mutate(plan.confirmation)}
                >
                  {prepare.isPending ? "Preparing…" : "Prepare in new worktree"}
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

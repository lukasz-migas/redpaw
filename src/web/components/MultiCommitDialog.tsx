/**
 * The same change in many repos: choose worktrees with uncommitted changes and their files, write
 * one commit message (or one per repo), then commit, push and optionally open a pull request in
 * each, after one confirmation. Uses only the whole-file commit and push of ADR 0007.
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
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { canOpenPull, type RepoRow } from "../../shared/board.ts";
import type { CreatedPull, NewPull } from "../../shared/types.ts";
import { post, useChanges } from "../api.ts";
import { ErrorText, TEXTAREA } from "./form.tsx";
import { commitMessage, KIND } from "./WorktreeChanges.tsx";

/** A worktree the dialog can commit in. */
export interface Candidate {
  path: string;
  label: string;
  branch: string | null;
  /** Counts and HEAD, so the file list is read again when they change. */
  stamp: string;
  canPush: boolean;
  /** The pull request the branch can have (repo and base), or null when it cannot have one. */
  pull: { target: string; base: string } | null;
}

/** What was chosen in one worktree. */
export interface Choice {
  /** The files to commit; null until the list of changes first arrives, which chooses them all. */
  files: string[] | null;
  /** Its own commit message; empty uses the shared one. */
  message: string;
}

export interface Step {
  candidate: Candidate;
  files: string[];
  message: string;
  push: boolean;
  pull: NewPull | null;
}

export interface StepResult {
  /** The worktree, which names the result. */
  path: string;
  label: string;
  committed: boolean;
  error: string | null;
  pull: CreatedPull | null;
}

/**
 * Every worktree on the board with changes to commit and no conflicts. Worktrees of the same repo
 * are told apart by their branch.
 */
export function commitCandidates(rows: RepoRow[]): Candidate[] {
  return rows.flatMap((row) => {
    const worktrees = (row.local?.worktrees ?? []).filter(
      (worktree) => !worktree.error && worktree.conflicted === 0 && worktree.changed + worktree.untracked > 0,
    );
    const name = `${row.owner === "local" ? "" : `${row.owner}/`}${row.name}`;
    return worktrees.map((worktree) => {
      const local = row.local as NonNullable<RepoRow["local"]>;
      const remote = row.remote;
      const pullable = canOpenPull(local, worktree, remote) && remote?.defaultBranch;
      return {
        path: worktree.path,
        label: worktrees.length > 1 ? `${name} (${worktree.branch ?? "detached HEAD"})` : name,
        branch: worktree.branch,
        stamp: `${worktree.changed}:${worktree.untracked}:${worktree.head}`,
        canPush: Boolean(local.origin && worktree.branch),
        pull: pullable && remote ? { target: remote.slug, base: remote.defaultBranch as string } : null,
      };
    });
  });
}

/**
 * What will run in each chosen worktree: its files, its own message or the shared one, a push when
 * asked and possible, and a pull request (title and body from the message) when asked and possible.
 */
export function multiCommitSteps(
  candidates: Candidate[],
  choices: Record<string, Choice>,
  shared: string,
  options: { push: boolean; pull: boolean },
): Step[] {
  return candidates.flatMap((candidate) => {
    const choice = choices[candidate.path];
    if (!choice?.files || choice.files.length === 0) return [];
    const message = choice.message.trim() || shared.trim();
    const push = options.push && candidate.canPush;
    const [title = "", ...rest] = message.split("\n");
    const pull: NewPull | null =
      push && options.pull && candidate.pull
        ? {
            path: candidate.path,
            ...candidate.pull,
            title: title.trim(),
            body: rest.join("\n").trim(),
            draft: false,
            reviewers: [],
            labels: [],
            assignees: [],
          }
        : null;
    return [{ candidate, files: choice.files, message, push, pull }];
  });
}

/** Commit (and push, and open a pull request) in each worktree in turn; one failure stops only its own repo. */
async function runSteps(steps: Step[], progress: (results: StepResult[]) => void): Promise<StepResult[]> {
  const results: StepResult[] = [];
  const text = (error: unknown) => (error instanceof Error ? error.message : String(error));
  for (const step of steps) {
    const result: StepResult = {
      path: step.candidate.path,
      label: step.candidate.label,
      committed: false,
      error: null,
      pull: null,
    };
    try {
      await post("/api/git/commit", {
        path: step.candidate.path,
        files: step.files,
        message: step.message,
        push: step.push,
      });
      result.committed = true;
      if (step.pull) result.pull = await post<CreatedPull>("/api/pull/create", step.pull);
    } catch (error) {
      result.error = result.committed ? `Committed, but the pull request failed: ${text(error)}` : text(error);
    }
    results.push(result);
    progress([...results]);
  }
  return results;
}

/** One worktree: a checkbox, then its changed files and its own message once chosen. */
function Pick({
  candidate,
  choice,
  onChange,
}: {
  candidate: Candidate;
  choice: Choice | undefined;
  onChange: (choice: Choice | undefined) => void;
}) {
  const changes = useChanges(choice ? candidate.path : null, candidate.stamp);
  const files = (changes.data ?? []).filter((file) => file.kind !== "conflicted");
  const loaded = changes.data !== undefined;
  useEffect(() => {
    if (choice && choice.files === null && loaded) onChange({ ...choice, files: files.map((file) => file.path) });
  }, [choice, loaded, files, onChange]);

  return (
    <li className="space-y-1.5 px-3 py-2">
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={choice !== undefined}
          onChange={(event) => onChange(event.target.checked ? { files: null, message: "" } : undefined)}
        />
        <span className="truncate">{candidate.label}</span>
        <span className="truncate font-mono text-xs text-muted-foreground">{candidate.branch ?? "detached"}</span>
      </label>
      {choice && (
        <div className="space-y-1.5 pl-6">
          <ErrorText error={changes.error} />
          <ul className="max-h-40 space-y-0.5 overflow-y-auto">
            {files.map((file) => (
              <li key={file.path}>
                <label className="flex items-center gap-1.5 font-mono text-xs">
                  <input
                    type="checkbox"
                    checked={choice.files?.includes(file.path) ?? false}
                    onChange={(event) => {
                      const chosen = choice.files ?? [];
                      onChange({
                        ...choice,
                        files: event.target.checked
                          ? [...chosen, file.path]
                          : chosen.filter((path) => path !== file.path),
                      });
                    }}
                  />
                  <span className={KIND[file.kind].className}>{KIND[file.kind].letter}</span>
                  <span className="truncate">{file.path}</span>
                </label>
              </li>
            ))}
          </ul>
          <Input
            aria-label={`Commit message for ${candidate.label}`}
            placeholder="Own commit message for this repo (optional)"
            className="h-7 text-xs"
            value={choice.message}
            onChange={(event) => onChange({ ...choice, message: event.target.value })}
          />
        </div>
      )}
    </li>
  );
}

/** The dialog that commits, and optionally pushes and opens pull requests, in several worktrees at once. */
export function MultiCommitDialog({ open, rows, onClose }: { open: boolean; rows: RepoRow[]; onClose: () => void }) {
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [push, setPush] = useState(true);
  const [pull, setPull] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [progress, setProgress] = useState<StepResult[]>([]);
  // the list is fixed while the dialog is open, so a commit does not remove a repo mid-way
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const run = useMutation({ mutationFn: (steps: Step[]) => runSteps(steps, setProgress) });

  // biome-ignore lint/correctness/useExhaustiveDependencies: rows change on every board refresh; only opening starts over
  useEffect(() => {
    if (!open) return;
    setCandidates(commitCandidates(rows));
    setChoices({});
    setConfirming(false);
    setProgress([]);
    run.reset();
  }, [open]);

  const steps = multiCommitSteps(candidates, choices, commitMessage(title, body), { push, pull });
  const missing = steps.some((step) => !step.message);
  const pulls = steps.filter((step) => step.pull).length;
  const done = run.isSuccess;
  const results = done ? (run.data ?? []) : progress;
  const failed = results.filter((result) => result.error).length;

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !run.isPending && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Commit in several repositories</DialogTitle>
          <DialogDescription>
            {done
              ? `${results.length - failed} succeeded, ${failed} failed.`
              : "The same change in many repos: choose the files of each, write one message, commit them all."}
          </DialogDescription>
        </DialogHeader>

        {run.isIdle && !confirming && (
          <div className="space-y-3">
            {candidates.length === 0 ? (
              <p className="text-sm text-muted-foreground">No worktree has changes to commit.</p>
            ) : (
              <ul className="max-h-[45dvh] divide-y overflow-y-auto rounded-lg border">
                {candidates.map((candidate) => (
                  <Pick
                    key={candidate.path}
                    candidate={candidate}
                    choice={choices[candidate.path]}
                    onChange={(choice) =>
                      setChoices((previous) => {
                        const next = { ...previous };
                        if (choice) next[candidate.path] = choice;
                        else delete next[candidate.path];
                        return next;
                      })
                    }
                  />
                ))}
              </ul>
            )}
            <Input
              aria-label="Commit title"
              placeholder="Commit title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
            />
            <textarea
              aria-label="Commit description"
              placeholder="Description (optional)"
              className={TEXTAREA}
              value={body}
              onChange={(event) => setBody(event.target.value)}
            />
            <div className="flex flex-wrap gap-4 text-sm">
              <label className="flex items-center gap-1.5">
                <input type="checkbox" checked={push} onChange={(event) => setPush(event.target.checked)} />
                Push after committing
              </label>
              <label className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={pull}
                  disabled={!push}
                  onChange={(event) => setPull(event.target.checked)}
                />
                Open a pull request where the branch is not the default branch
              </label>
            </div>
          </div>
        )}

        {run.isIdle && confirming && (
          <ul className="divide-y rounded-lg border text-sm">
            {steps.map((step) => (
              <li key={step.candidate.path} className="space-y-0.5 px-3 py-2">
                <div className="flex gap-2">
                  <span className="truncate">{step.candidate.label}</span>
                  <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                    {step.files.length} file{step.files.length === 1 ? "" : "s"}
                    {step.push ? ", push" : ""}
                    {step.pull ? `, pull request into ${step.pull.base}` : ""}
                  </span>
                </div>
                <div className="truncate text-xs text-muted-foreground">{step.message.split("\n")[0]}</div>
              </li>
            ))}
          </ul>
        )}

        {run.isPending && <Progress value={results.length} max={Math.max(steps.length, 1)} aria-label="Committing" />}
        {!run.isIdle && (
          <ul className="divide-y rounded-lg border">
            {results.map((result) => (
              <li key={result.path} className="flex items-start gap-2 px-3 py-1.5 text-sm">
                {result.error ? (
                  <CircleX aria-label="Failed" className="mt-0.5 size-4 shrink-0 text-red-500" />
                ) : (
                  <CircleCheck aria-label="Succeeded" className="mt-0.5 size-4 shrink-0 text-emerald-500" />
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{result.label}</span>
                  <span className="block text-xs whitespace-pre-wrap break-words text-muted-foreground">
                    {result.error ??
                      (result.pull ? (
                        <a href={result.pull.url} target="_blank" rel="noreferrer" className="underline">
                          Pull request #{result.pull.number}
                        </a>
                      ) : (
                        "Committed"
                      ))}
                  </span>
                </span>
              </li>
            ))}
            {run.isPending && (
              <li className="px-3 py-1.5 text-sm text-muted-foreground">
                Working on {results.length + 1} of {steps.length}
              </li>
            )}
          </ul>
        )}
        <ErrorText error={run.error} />

        <DialogFooter>
          {done ? (
            <Button onClick={onClose}>Close</Button>
          ) : confirming ? (
            <>
              <Button variant="outline" disabled={run.isPending} onClick={() => setConfirming(false)}>
                Back
              </Button>
              <Button disabled={run.isPending} onClick={() => run.mutate(steps)}>
                {run.isPending
                  ? "Committing"
                  : `Commit in ${steps.length} repo${steps.length === 1 ? "" : "s"}${push ? " and push" : ""}${pulls ? `, open ${pulls} pull request${pulls === 1 ? "" : "s"}` : ""}`}
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={onClose}>
                Cancel
              </Button>
              <Button disabled={steps.length === 0 || missing} onClick={() => setConfirming(true)}>
                Review {steps.length} commit{steps.length === 1 ? "" : "s"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

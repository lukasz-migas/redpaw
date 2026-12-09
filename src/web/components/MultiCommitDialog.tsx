/**
 * The same change in many repos: choose worktrees with uncommitted changes and their files, write
 * one commit message (or one per repo), then commit, push and optionally open a pull request in
 * each, after one confirmation. Uses only the whole-file commit and push of ADR 0007. Each repo
 * reports its steps apart, and a failed one can be retried from the step that failed. The dialog
 * can be closed while it runs; a toast keeps showing the progress and then the outcome.
 */

import { useIsMutating, useMutation } from "@tanstack/react-query";
import { CircleCheck, CircleHelp, CircleX } from "lucide-react";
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
import type { MultiCommitItem, MultiCommitOutcome, NewPull } from "../../shared/types.ts";
import { postLines, useChanges } from "../api.ts";
import { useTextDraft, worktreeDraftKey } from "../drafts.ts";
import { errorMessage, finishSteps, showProgress, showToast } from "../toast.ts";
import { ErrorText, RestoredDraft, TEXTAREA } from "./form.tsx";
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

const itemOf = (step: Step, commit: string | null): MultiCommitItem => ({
  path: step.candidate.path,
  files: step.files,
  message: step.message,
  push: step.push,
  pull: step.pull,
  commit,
});

/** What to send for the first run: every step, with nothing committed yet. */
export function multiCommitItems(steps: Step[]): MultiCommitItem[] {
  return steps.map((step) => itemOf(step, null));
}

/**
 * What to send for a retry: the steps that failed, each with the commit made before, so the server
 * checks that commit and goes on from the step that failed instead of committing again. A step
 * with no answer is left out: the server may still be working on it, so it needs a new batch once
 * the board shows what happened.
 */
export function retryItems(steps: Step[], outcomes: Record<string, MultiCommitOutcome>): MultiCommitItem[] {
  return steps.flatMap((step) => {
    const outcome = outcomes[step.candidate.path];
    return outcome?.failed ? [itemOf(step, outcome.commit)] : [];
  });
}

/** The outcomes with a new one, which keeps the commit an earlier attempt recorded if it has none. */
export function recordOutcome(
  outcomes: Record<string, MultiCommitOutcome>,
  outcome: MultiCommitOutcome,
): Record<string, MultiCommitOutcome> {
  const commit = outcome.commit ?? outcomes[outcome.path]?.commit ?? null;
  return { ...outcomes, [outcome.path]: { ...outcome, commit } };
}

const STEP_NAME = { commit: "Commit", push: "Push", pull: "Pull request" } as const;

/** What happened in one worktree, step by step, up to the step that failed and why. */
export function outcomeText(outcome: MultiCommitOutcome): string {
  const done = [outcome.commit && `Committed ${outcome.commit.slice(0, 7)}`, outcome.pushed && "pushed"]
    .filter(Boolean)
    .join(", ");
  if (!outcome.failed) return done;
  const failed = `${STEP_NAME[outcome.failed.step]} failed: ${outcome.failed.error}`;
  return done ? `${done}. ${failed}` : failed;
}

/** One worktree: a checkbox, then its changed files and its own message once chosen. */
function Pick({
  candidate,
  choice,
  prefer,
  onChange,
}: {
  candidate: Candidate;
  choice: Choice | undefined;
  /** The files to choose when the list arrives, instead of all of them. */
  prefer?: string[];
  onChange: (choice: Choice | undefined) => void;
}) {
  const changes = useChanges(choice ? candidate.path : null, candidate.stamp);
  const files = (changes.data ?? []).filter((file) => file.kind !== "conflicted");
  const loaded = changes.data !== undefined;
  useEffect(() => {
    if (choice && choice.files === null && loaded) {
      const paths = files.map((file) => file.path);
      onChange({ ...choice, files: prefer ? paths.filter((path) => prefer.includes(path)) : paths });
    }
  }, [choice, loaded, files, prefer, onChange]);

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

/** Marks the commit-many mutation, so a dialog opened again sees one still running. */
const COMMIT_MANY_KEY = ["commit-many"];

/** One worktree, its files and a message, chosen up front (a requirement bump of a release run). */
export interface CommitPreset {
  path: string;
  files: string[];
  message: string;
}

/**
 * The dialog that commits, and optionally pushes and opens pull requests, in several worktrees at
 * once. With a `preset`, it offers only that worktree, with its files and message chosen.
 */
export function MultiCommitDialog({
  open,
  rows,
  preset = null,
  onClose,
}: {
  open: boolean;
  rows: RepoRow[];
  preset?: CommitPreset | null;
  onClose: () => void;
}) {
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  // kept until the batch starts; a preset worktree's apart, so it does not replace the shared one
  const draftKey = preset ? worktreeDraftKey("commit-many", preset.path) : "commit-many";
  const [title, setTitle, titleRestored] = useTextDraft(`${draftKey}:title`);
  const [body, setBody, bodyRestored] = useTextDraft(`${draftKey}:body`);
  const [push, setPush] = useState(true);
  const [pull, setPull] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // the list is fixed while the dialog is open, so a commit does not remove a repo mid-way
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  // the steps confirmed, kept for retries, and the latest outcome of each worktree
  const [batch, setBatch] = useState<Step[]>([]);
  const [outcomes, setOutcomes] = useState<Record<string, MultiCommitOutcome>>({});
  const [answered, setAnswered] = useState(0);
  const run = useMutation({
    mutationKey: COMMIT_MANY_KEY,
    // goes on after the dialog closes, with its progress in a toast
    mutationFn: async (items: MultiCommitItem[]) => {
      setAnswered(0);
      const label = new Map(candidates.map((candidate) => [candidate.path, candidate.label]));
      const results: { name: string; ok: boolean; message: string }[] = [];
      const busy = `Committing in ${items.length} repo${items.length === 1 ? "" : "s"}`;
      const toast = showProgress(busy, 0, items.length);
      try {
        await postLines<MultiCommitOutcome>("/api/git/commit-many", { items }, (outcome) => {
          setOutcomes((previous) => recordOutcome(previous, outcome));
          setAnswered((count) => count + 1);
          results.push({
            name: label.get(outcome.path) ?? outcome.path,
            ok: !outcome.failed,
            message: outcomeText(outcome),
          });
          showProgress(busy, results.length, items.length, toast);
        });
      } catch (error) {
        showToast("error", errorMessage(error), toast);
        throw error;
      }
      finishSteps(
        toast,
        results,
        `Committed in ${results.length} repo${results.length === 1 ? "" : "s"}`,
        items.length,
      );
    },
  });
  // a batch started before this dialog was opened again; the server turns its repos away
  const elsewhere = useIsMutating({ mutationKey: COMMIT_MANY_KEY }) > (run.isPending ? 1 : 0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: rows change on every board refresh; only opening starts over
  useEffect(() => {
    if (!open) return;
    const all = commitCandidates(rows);
    setCandidates(preset ? all.filter((candidate) => candidate.path === preset.path) : all);
    setChoices(preset ? { [preset.path]: { files: null, message: "" } } : {});
    if (preset) {
      // the run waits for the change on origin, so a requirement is always pushed
      setTitle(preset.message);
      setBody("");
      setPush(true);
      setPull(false);
    }
    setConfirming(false);
    setBatch([]);
    setOutcomes({});
    run.reset();
  }, [open]);

  const steps = multiCommitSteps(candidates, choices, commitMessage(title, body), { push, pull });
  const missing = steps.some((step) => !step.message);
  const pulls = steps.filter((step) => step.pull).length;
  const started = batch.length > 0;
  const done = started && (run.isSuccess || run.isError);
  const retry = retryItems(batch, outcomes);
  // steps the server never answered for, because the connection broke
  const unknown = done ? batch.filter((step) => !outcomes[step.candidate.path]).length : 0;
  const running = run.variables?.length ?? 0;

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{preset ? "Commit and push the requirement" : "Commit in several repositories"}</DialogTitle>
          <DialogDescription>
            {done
              ? `${batch.length - retry.length - unknown} succeeded, ${retry.length} failed${unknown ? `, ${unknown} unknown` : ""}.`
              : "The same change in many repos: choose the files of each, write one message, commit them all."}
          </DialogDescription>
        </DialogHeader>

        {!started && !confirming && (
          <div className="space-y-3">
            {candidates.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {preset
                  ? "The clone has no changes to commit yet. Edit the file first."
                  : "No worktree has changes to commit."}
              </p>
            ) : (
              <ul className="max-h-[45dvh] divide-y overflow-y-auto rounded-lg border">
                {candidates.map((candidate) => (
                  <Pick
                    key={candidate.path}
                    candidate={candidate}
                    choice={choices[candidate.path]}
                    prefer={preset?.path === candidate.path ? preset.files : undefined}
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
            <RestoredDraft
              restored={titleRestored ?? bodyRestored}
              onDiscard={() => {
                setTitle("");
                setBody("");
              }}
            />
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

        {!started && confirming && (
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

        {run.isPending && <Progress value={answered} max={Math.max(running, 1)} aria-label="Committing" />}
        {started && (
          <ul className="divide-y rounded-lg border">
            {batch.map(({ candidate }) => {
              const outcome = outcomes[candidate.path];
              if (!outcome && !done) return null;
              if (!outcome) {
                return (
                  <li key={candidate.path} className="flex items-start gap-2 px-3 py-1.5 text-sm">
                    <CircleHelp aria-label="Unknown" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{candidate.label}</span>
                      <span className="block text-xs text-muted-foreground">
                        Result unknown: the connection broke before this repo answered. Refresh the board and check it,
                        then commit what is left in a new batch.
                      </span>
                    </span>
                  </li>
                );
              }
              return (
                <li key={candidate.path} className="flex items-start gap-2 px-3 py-1.5 text-sm">
                  {outcome.failed ? (
                    <CircleX aria-label="Failed" className="mt-0.5 size-4 shrink-0 text-bad" />
                  ) : (
                    <CircleCheck aria-label="Succeeded" className="mt-0.5 size-4 shrink-0 text-ok" />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{candidate.label}</span>
                    <span className="block text-xs whitespace-pre-wrap break-words text-muted-foreground">
                      {outcomeText(outcome)}
                      {outcome.pull && (
                        <>
                          {". "}
                          <a href={outcome.pull.url} target="_blank" rel="noreferrer" className="underline">
                            Pull request #{outcome.pull.number}
                          </a>
                          {outcome.pull.existing ? " was already open" : ""}
                        </>
                      )}
                    </span>
                  </span>
                </li>
              );
            })}
            {run.isPending && (
              <li className="px-3 py-1.5 text-sm text-muted-foreground">
                Working on {Math.min(answered + 1, running)} of {running}
              </li>
            )}
          </ul>
        )}
        {done && retry.length > 0 && (
          <p className="text-xs text-muted-foreground">
            A retry checks what each repo already did, then goes on from the step that failed: a commit that landed is
            not made again, and an open pull request is not opened twice.
          </p>
        )}
        {elsewhere && !started && (
          <p className="text-xs text-muted-foreground">
            An earlier batch is still running; its progress is at the bottom right. Commit once that is done.
          </p>
        )}

        <DialogFooter>
          {done ? (
            <>
              <Button variant={retry.length > 0 ? "outline" : "default"} onClick={onClose}>
                Close
              </Button>
              {retry.length > 0 && (
                <Button onClick={() => run.mutate(retry)}>
                  Retry {retry.length} failed repo{retry.length === 1 ? "" : "s"}
                </Button>
              )}
            </>
          ) : confirming ? (
            <>
              {run.isPending ? (
                <Button variant="outline" onClick={onClose}>
                  Run in background
                </Button>
              ) : (
                <Button variant="outline" onClick={() => setConfirming(false)}>
                  Back
                </Button>
              )}
              <Button
                disabled={run.isPending || elsewhere}
                onClick={() => {
                  setBatch(steps);
                  run.mutate(multiCommitItems(steps));
                  // the batch holds the message now, for retries too
                  setTitle("");
                  setBody("");
                }}
              >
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

/**
 * The same change in many repos: choose worktrees with uncommitted changes and their files, write
 * one commit message (or one per repo, which AI can write from each repo's diff), then commit, push
 * and optionally open a pull request in each, after one confirmation. Uses only the whole-file commit and push of ADR 0007. Each repo
 * reports its steps apart, and a failed one can be retried from the step that failed. The dialog
 * can be closed while it runs; a toast keeps showing the progress and then the outcome.
 */

import { type UseQueryResult, useIsMutating, useMutation, useQueries } from "@tanstack/react-query";
import { CircleCheck, CircleHelp, CircleX, Sparkles } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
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
import { cn } from "@/lib/utils";
import { commitChoice } from "../../shared/ai.ts";
import { canCommit, canOpenPull, commitManyLabel, type RepoRow } from "../../shared/board.ts";
import { issueReferences } from "../../shared/markdown.ts";
import {
  AI_PROVIDERS,
  type CommitDraft,
  type FileChange,
  type MultiCommitItem,
  type MultiCommitOutcome,
  type NewPull,
} from "../../shared/types.ts";
import { useAiFlash } from "../aiFlash.ts";
import { changesQuery, post, postLines, useConfig } from "../api.ts";
import { useTextDraft, worktreeDraftKey } from "../drafts.ts";
import { errorMessage, finishSteps, showProgress, showToast } from "../toast.ts";
import { ErrorText, OpenWorktreeTerminal, RestoredDraft, TEXTAREA } from "./form.tsx";
import { MentionTextarea } from "./MentionTextarea.tsx";
import { commitMessage, KIND, suggestedTitle, useFocusCount } from "./WorktreeChanges.tsx";

/** A worktree the dialog can commit in. */
export interface Candidate {
  path: string;
  /** The board row (repo) the worktree belongs to. */
  repo: string;
  /** GitHub context for bare references, including clones with no GitHub data on the board yet. */
  slug: string | null;
  /** The repo the mentions API can search, once its GitHub data is on the board. */
  mentionSlug: string | null;
  label: string;
  branch: string | null;
  canPush: boolean;
  /** The pull request the branch can have (repo and base), or null when it cannot have one. */
  pull: { target: string; base: string } | null;
}

/** What was chosen in one worktree. */
export interface Choice {
  /** The files to commit, or null until there is a current file list. */
  files: string[] | null;
  /** Its own commit message; empty uses the shared one. */
  message: string;
  /** The title suggested when one to three files are chosen, like "Update a.ts"; used when no message is written. */
  hint?: string | null;
}

interface FilePick {
  included: ReadonlyMap<string, boolean>;
  message: string;
}

/** Resolve a pick from a completed read, retaining explicit exclusions through refreshes. */
export function currentCommitChoice(
  read: Pick<UseQueryResult<FileChange[]>, "data" | "isSuccess" | "fetchStatus">,
  pick: FilePick,
  prefer?: string[],
): Choice {
  const { data } = read;
  if (!data || !read.isSuccess || read.fetchStatus !== "idle" || data.some(({ kind }) => kind === "conflicted")) {
    return { files: null, message: pick.message };
  }
  const chosen = data.filter(({ path }) => pick.included.get(path) ?? (!prefer || prefer.includes(path)));
  return { files: chosen.map(({ path }) => path), message: pick.message, hint: suggestedTitle(chosen) };
}

/** What a worktree commits: its own message, else the shared one, else its suggested title. */
export function effectiveMessage(choice: Choice, shared: string): string {
  return choice.message.trim() || shared.trim() || choice.hint || "";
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
    const worktrees = (row.local?.worktrees ?? []).filter(canCommit);
    const name = `${row.owner === "local" ? "" : `${row.owner}/`}${row.name}`;
    return worktrees.map((worktree) => {
      const local = row.local as NonNullable<RepoRow["local"]>;
      const remote = row.remote;
      const pullable = canOpenPull(local, worktree, remote) && remote?.defaultBranch;
      return {
        path: worktree.path,
        repo: row.key,
        slug: remote?.slug ?? local.slug ?? null,
        mentionSlug: remote?.slug ?? null,
        label: worktrees.length > 1 ? `${name} (${worktree.branch ?? "detached HEAD"})` : name,
        branch: worktree.branch,
        canPush: Boolean(local.origin && worktree.branch),
        pull: pullable && remote ? { target: remote.slug, base: remote.defaultBranch as string } : null,
      };
    });
  });
}

/** Show the commit message verbatim with links to its GitHub issues and pull requests. */
export function CommitMessagePreview({ message, slug }: { message: string; slug: string | null }) {
  let end = 0;
  const parts = issueReferences(message, slug).flatMap(({ label, repo, number, index }) => {
    const before = message.slice(end, index);
    end = index + label.length;
    return [
      before,
      <a
        key={index}
        href={`https://github.com/${repo}/issues/${number}`}
        target="_blank"
        rel="noreferrer"
        aria-label={`${repo}#${number}`}
        title={`${repo}#${number}`}
        className="underline underline-offset-2 hover:text-foreground"
      >
        {label}
      </a>,
    ];
  });
  return (
    <div className="text-xs whitespace-pre-wrap break-words text-muted-foreground">
      {parts}
      {message.slice(end)}
    </div>
  );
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
    const message = effectiveMessage(choice, shared);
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

/** How many AI commit messages are written at once; each one runs a local AI CLI. */
const DRAFTS_AT_ONCE = 3;

/** A worktree whose commit message AI should write, from the diff of these files. */
export interface DraftTarget {
  path: string;
  files: string[];
}

/**
 * The chosen worktrees AI can write a message for: those with files chosen. Unless `overwrite`,
 * a worktree that has its own message keeps it.
 */
export function draftTargets(
  candidates: Candidate[],
  choices: Record<string, Choice>,
  { overwrite = false }: { overwrite?: boolean } = {},
): DraftTarget[] {
  return candidates.flatMap((candidate) => {
    const choice = choices[candidate.path];
    if (!choice?.files || choice.files.length === 0) return [];
    if (!overwrite && choice.message.trim()) return [];
    return [{ path: candidate.path, files: choice.files }];
  });
}

/** Whether two file lists hold the same paths, in any order. */
export function sameFiles(a: string[] | null, b: string[]): boolean {
  return a !== null && a.length === b.length && b.every((path) => a.includes(path));
}

/** Runs `work` on every item, at most `limit` at once, and resolves when all are done. */
export async function runLimited<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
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
function WorktreePick({
  candidate,
  read,
  pick,
  choice,
  shared,
  drafting,
  drafted,
  draftError,
  onDraft,
  onChange,
}: {
  candidate: Candidate;
  read: UseQueryResult<FileChange[]> | undefined;
  pick: FilePick | undefined;
  choice: Choice | undefined;
  /** The shared message, which a hint does not replace. */
  shared: string;
  /** Whether AI is writing this worktree's message. */
  drafting: boolean;
  drafted: boolean;
  /** Why AI could not write the message, if it failed. */
  draftError?: string;
  /** Write this worktree's message with AI; absent when AI commit messages are off. */
  onDraft?: () => void;
  onChange: (pick: FilePick | undefined) => void;
}) {
  const files = read?.data ?? [];
  const conflicted = files.some(({ kind }) => kind === "conflicted");
  const hint = choice?.hint;
  const effective = choice?.files?.length && !drafting ? effectiveMessage(choice, shared).split("\n")[0] : "";

  return (
    <li className="space-y-1.5 px-3 py-2">
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={pick !== undefined}
          onChange={(event) => onChange(event.target.checked ? { included: new Map(), message: "" } : undefined)}
        />
        <span className="truncate">{candidate.label}</span>
        <span className="truncate font-mono text-xs text-muted-foreground">{candidate.branch ?? "detached"}</span>
      </label>
      {pick && (
        <div className="space-y-1.5 pl-6">
          <ErrorText error={read?.error ?? (conflicted ? "Resolve this worktree's conflicts first." : null)} />
          {!read?.error && !conflicted && !choice?.files && (
            <p className="text-xs text-muted-foreground" role="status">
              Reading changed files
            </p>
          )}
          <ul className="max-h-40 space-y-0.5 overflow-y-auto">
            {files.map((file) => (
              <li key={file.path}>
                <label className="flex items-center gap-1.5 font-mono text-xs">
                  <input
                    type="checkbox"
                    checked={choice?.files?.includes(file.path) ?? false}
                    // the message AI is writing describes these files
                    disabled={drafting || !choice?.files}
                    onChange={(event) => {
                      const included = new Map(pick.included).set(file.path, event.target.checked);
                      onChange({ ...pick, included });
                    }}
                  />
                  <span className={KIND[file.kind].className}>{KIND[file.kind].letter}</span>
                  <span className="truncate">{file.path}</span>
                </label>
              </li>
            ))}
          </ul>
          <div className="flex items-start gap-1">
            <MentionTextarea
              slug={candidate.mentionSlug}
              inline
              aria-label={`Commit message for ${candidate.label}`}
              placeholder={
                shared.trim()
                  ? "Own commit message for this repo (optional); empty uses the shared one"
                  : (hint ??
                    "Own commit message for this repo (optional): a title, then a blank line and a description")
              }
              className={cn(TEXTAREA, "min-h-14 text-xs", drafting ? "ai-writing" : drafted && "ai-written")}
              disabled={drafting}
              value={pick.message}
              onChange={(message) => onChange({ ...pick, message })}
            />
            {onDraft && (
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={drafting || !choice?.files?.length}
                aria-label={`Write the commit message for ${candidate.label} with AI`}
                title="Write this repo's message with AI from the diff of its chosen files"
                onClick={onDraft}
              >
                <Sparkles className={cn(drafting && "animate-pulse")} />
              </Button>
            )}
          </div>
          {!pick.message.trim() && effective && (
            <p className="truncate text-xs text-muted-foreground">Will commit: {effective}</p>
          )}
          {draftError && <p className="text-xs text-bad">{draftError}</p>}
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
  resumePath,
  onClose,
}: {
  open: boolean;
  rows: RepoRow[];
  preset?: CommitPreset | null;
  /** Worktree of a saved preset message. The user chooses its files again. */
  resumePath?: string;
  onClose: () => void;
}) {
  const [picks, setPicks] = useState<Record<string, FilePick>>({});
  // kept until the batch starts; a preset worktree's apart, so it does not replace the shared one
  const path = preset?.path ?? resumePath;
  const draftKey = path ? worktreeDraftKey("commit-many", path) : "commit-many";
  const [title, setTitle, titleRestored] = useTextDraft(`${draftKey}:title`);
  const [body, setBody, bodyRestored] = useTextDraft(`${draftKey}:body`);
  const [push, setPush] = useState(true);
  const [pull, setPull] = useState(false);
  const [reviewedSelection, setReviewedSelection] = useState<string | null>(null);
  // the list is fixed while the dialog is open, so a commit does not remove a repo mid-way
  const [listedCandidates, setCandidates] = useState<Candidate[]>([]);
  // the steps confirmed, kept for retries, and the latest outcome of each worktree
  const [batch, setBatch] = useState<Step[]>([]);
  const [outcomes, setOutcomes] = useState<Record<string, MultiCommitOutcome>>({});
  const [answered, setAnswered] = useState(0);
  // worktrees whose message AI is writing, and why a draft failed
  const [drafting, setDrafting] = useState<ReadonlySet<string>>(new Set());
  const { flashing: drafted, flash, clear } = useAiFlash();
  const [draftErrors, setDraftErrors] = useState<Record<string, string>>({});
  const started = batch.length > 0;
  const confirming = reviewedSelection !== null;
  const focusCount = useFocusCount();
  const dialogId = useId();
  const liveCandidates = new Map(commitCandidates(rows).map((candidate) => [candidate.path, candidate]));
  const candidates = listedCandidates.map((candidate) => liveCandidates.get(candidate.path) ?? candidate);
  const liveWorktrees = new Map(
    rows.flatMap((row) => row.local?.worktrees.map((tree) => [tree.path, tree] as const) ?? []),
  );
  const reads = useQueries({
    queries: candidates.map(({ path }) => {
      const live = liveWorktrees.get(path);
      const stamp = live && `${live.branch}:${live.head}:${live.changed}:${live.untracked}:${live.conflicted}`;
      return {
        // A new focus key starts a fresh read even if the previous one is still in flight.
        ...changesQuery(path, `${stamp}:${dialogId}:${focusCount}`),
        enabled: open && !started && Boolean(picks[path]),
      };
    }),
  });
  const choices: Record<string, Choice> = Object.fromEntries(
    candidates.flatMap(({ path }, index) => {
      const pick = picks[path];
      const read = reads[index];
      return pick && read
        ? [[path, currentCommitChoice(read, pick, preset?.path === path ? preset.files : undefined)]]
        : [];
    }),
  );
  // counts openings and closings, so a draft answered after the dialog closed is dropped
  const session = useRef(0);
  // the latest choices, for drafts that answer later
  const latestChoices = useRef(choices);
  latestChoices.current = choices;
  const config = useConfig();
  const aiProvider = config ? commitChoice(config).provider : "none";
  // a release run's requirement keeps the message the run chose
  const aiOn = !preset && aiProvider !== "none";
  const draftMessages = async (targets: DraftTarget[]) => {
    const started = session.current;
    const paths = targets.map((target) => target.path);
    for (const path of paths) clear(path);
    setDrafting((previous) => new Set([...previous, ...paths]));
    setDraftErrors((previous) =>
      Object.fromEntries(Object.entries(previous).filter(([path]) => !paths.includes(path))),
    );
    await runLimited(targets, DRAFTS_AT_ONCE, async ({ path, files }) => {
      let outcome: { message: string } | { error: string };
      try {
        const draft = await post<CommitDraft>("/api/git/commit-message", { path, files });
        outcome = { message: commitMessage(draft.title, draft.body) };
      } catch (error) {
        outcome = { error: errorMessage(error) };
      }
      if (session.current !== started) return;
      setDrafting((previous) => {
        const next = new Set(previous);
        next.delete(path);
        return next;
      });
      // a worktree unchecked meanwhile stays unchecked, with no message or error
      const choice = latestChoices.current[path];
      if (!choice) return;
      if ("error" in outcome) {
        setDraftErrors((previous) => ({ ...previous, [path]: outcome.error }));
      } else if (!sameFiles(choice.files, files)) {
        // unchecked and checked again, so the files may differ from those the message describes
        setDraftErrors((previous) => ({
          ...previous,
          [path]: "The chosen files changed while AI was writing, so its message was dropped. Write it again.",
        }));
      } else {
        const { message } = outcome;
        flash(path);
        setPicks((previous) => {
          const current = previous[path];
          return current ? { ...previous, [path]: { ...current, message } } : previous;
        });
      }
    });
  };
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
    // drafts still running belong to the opening before
    session.current++;
    setDrafting(new Set());
    for (const path of drafted) clear(path);
    if (!open) return;
    const all = commitCandidates(rows);
    setCandidates(path ? all.filter((candidate) => candidate.path === path) : all);
    setPicks(preset ? { [preset.path]: { included: new Map(), message: "" } } : {});
    if (preset) {
      // the run waits for the change on origin, so a requirement is always pushed
      setTitle(preset.message);
      setBody("");
      setPush(true);
      setPull(false);
    }
    setReviewedSelection(null);
    setBatch([]);
    setOutcomes({});
    setDraftErrors({});
    run.reset();
  }, [open]);

  const steps = multiCommitSteps(candidates, choices, commitMessage(title, body), { push, pull });
  const mentionSlugs = [
    ...new Set(candidates.flatMap(({ path, mentionSlug }) => (choices[path] && mentionSlug ? [mentionSlug] : []))),
  ];
  const missing = steps.some((step) => !step.message);
  const filesReady = Object.values(choices).every(({ files }) => files !== null);
  const selection = JSON.stringify(steps.map(({ candidate, files }) => [candidate.path, candidate.branch, files]));
  const changedSinceReview = confirming && filesReady && reviewedSelection !== selection;
  const toDraft = draftTargets(candidates, choices).filter((target) => !drafting.has(target.path));
  // only drafts for worktrees still chosen hold up the review
  const draftingChosen = candidates.filter(
    (candidate) => choices[candidate.path] && drafting.has(candidate.path),
  ).length;
  const repoCount = new Set(candidates.map((candidate) => candidate.repo)).size;
  const pulls = steps.filter((step) => step.pull).length;
  const done = started && (run.isSuccess || run.isError);
  const retry = retryItems(batch, outcomes);
  // steps the server never answered for, because the connection broke
  const unknown = done ? batch.filter((step) => !outcomes[step.candidate.path]).length : 0;
  const running = run.variables?.length ?? 0;

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {preset ? "Commit and push the requirement" : commitManyLabel(repoCount, candidates.length)}
          </DialogTitle>
          <DialogDescription>
            {done
              ? `${batch.length - retry.length - unknown} succeeded, ${retry.length} failed${unknown ? `, ${unknown} unknown` : ""}.`
              : "Choose the files of each worktree, write one message or one for each, then commit them all."}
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
                {candidates.map((candidate, index) => (
                  <WorktreePick
                    key={candidate.path}
                    candidate={candidate}
                    read={reads[index]}
                    pick={picks[candidate.path]}
                    choice={choices[candidate.path]}
                    shared={commitMessage(title, body)}
                    drafting={drafting.has(candidate.path)}
                    drafted={drafted.has(candidate.path)}
                    draftError={draftErrors[candidate.path]}
                    onDraft={
                      aiOn
                        ? () => {
                            const target = draftTargets(candidates, choices, { overwrite: true }).find(
                              (each) => each.path === candidate.path,
                            );
                            if (target) void draftMessages([target]);
                          }
                        : undefined
                    }
                    onChange={(pick) => {
                      if (!pick) clear(candidate.path);
                      setPicks((previous) => {
                        const next = { ...previous };
                        if (pick) next[candidate.path] = pick;
                        else delete next[candidate.path];
                        return next;
                      });
                    }}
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
            {aiOn && candidates.length > 0 && (
              <div className="flex items-center justify-end gap-2">
                {draftingChosen > 0 && (
                  <span className="text-xs text-muted-foreground">
                    Writing {draftingChosen} message{draftingChosen === 1 ? "" : "s"}
                  </span>
                )}
                <Button
                  variant="outline"
                  size="xs"
                  disabled={toDraft.length === 0}
                  title={`Write a message with ${AI_PROVIDERS[aiProvider]} for each chosen repo that has no message of its own, from the diff of its chosen files`}
                  onClick={() => void draftMessages(toDraft)}
                >
                  <Sparkles /> Write {toDraft.length > 0 ? `${toDraft.length} ` : ""}message
                  {toDraft.length === 1 ? "" : "s"} with AI
                </Button>
              </div>
            )}
            <MentionTextarea
              data-draft-key={`${draftKey}:title`}
              slugs={mentionSlugs}
              singleLine
              inline
              aria-label="Commit title"
              placeholder={aiOn ? "Shared commit title, for repos without their own message" : "Commit title"}
              value={title}
              onChange={setTitle}
            />
            <MentionTextarea
              data-draft-key={`${draftKey}:body`}
              slugs={mentionSlugs}
              inline
              aria-label="Commit description"
              placeholder="Description (optional)"
              className={TEXTAREA}
              value={body}
              onChange={setBody}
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

        {!started && confirming && !filesReady && (
          <p className="text-sm text-muted-foreground" role="status">
            Waiting for current file lists. Go back to see any read errors.
          </p>
        )}
        {!started && changedSinceReview && (
          <p className="text-sm text-warn" role="status">
            The file selection changed. Go back to review it.
          </p>
        )}
        {!started && confirming && filesReady && !changedSinceReview && (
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
                <CommitMessagePreview message={step.message} slug={step.candidate.slug} />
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
              const local = rows.find((row) => row.key === candidate.repo)?.local;
              const canOpenTerminal = local?.worktrees.some(
                (tree) => tree.path === candidate.path && !tree.error && (tree.clone || !local.error),
              );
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
                    {canOpenTerminal && (outcome.failed?.step === "commit" || outcome.failed?.step === "push") && (
                      <OpenWorktreeTerminal path={candidate.path} />
                    )}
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
                <Button variant="outline" onClick={() => setReviewedSelection(null)}>
                  Back
                </Button>
              )}
              <Button
                disabled={
                  run.isPending || elsewhere || !filesReady || changedSinceReview || steps.length === 0 || missing
                }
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
              <Button
                disabled={!filesReady || steps.length === 0 || missing || draftingChosen > 0}
                onClick={() => setReviewedSelection(selection)}
              >
                Review {steps.length} commit{steps.length === 1 ? "" : "s"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

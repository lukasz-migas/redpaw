/**
 * The uncommitted changes of one worktree on the repo page: a filterable file list, the diff of the
 * file in focus, and a commit form with title and body. Files are committed whole.
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, FishingHook, ScanSearch, Search, Sparkles } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import { cn } from "@/lib/utils";
import { commitChoice } from "../../shared/ai.ts";
import {
  AI_PROVIDERS,
  type CommitCheckout,
  type CommitDraft,
  type CommitReview,
  type CreatedPull,
  type FileChange,
  type PreCommitResult,
  type PullThread,
  type ReviewFinding,
  type WorktreeState,
} from "../../shared/types.ts";
import { useAiFlash } from "../aiFlash.ts";
import { openAtLine, post, RequestError, useChanges, useConfig, useFileDiff, worktreeBlobUrl } from "../api.ts";
import { useTextDraft, worktreeDraftKey } from "../drafts.ts";
import { stepRow } from "../rowNav.ts";
import { shortcutHint, useShortcut } from "../shortcuts.ts";
import { showToast, tracked } from "../toast.ts";
import { DIFF_STYLE_OPTIONS, Diff, type DiffStyle, useDiffStyle } from "./Diff.tsx";
import { ErrorText, RestoredDraft, TEXTAREA } from "./form.tsx";
import { MentionTextarea } from "./MentionTextarea.tsx";
import { RichDiff } from "./RichDiff.tsx";

export const KIND: Record<FileChange["kind"], { letter: string; className: string }> = {
  modified: { letter: "M", className: "text-warn" },
  added: { letter: "A", className: "text-ok" },
  deleted: { letter: "D", className: "text-bad" },
  renamed: { letter: "R", className: "text-info" },
  untracked: { letter: "?", className: "text-ok" },
  conflicted: { letter: "!", className: "text-bad" },
};

const MENU = "z-50 min-w-52 rounded-lg border bg-popover p-1 text-sm text-popover-foreground shadow-md outline-none";
const MENU_ITEM =
  "flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 outline-none select-none data-highlighted:bg-muted";

/** Diffs longer than this wait for a click, so a generated file does not freeze the page. */
const LARGE_DIFF_LINES = 3000;
const NO_THREADS: PullThread[] = [];

/** Keep the latest successful read for this identity when its stamped query has no data. */
function useLastGoodRead<T>(queryKey: string[], current: T | undefined): T | undefined {
  const client = useQueryClient();
  const identity = JSON.stringify(queryKey);
  const [last, setLast] = useState<{ identity: string; data: T }>();
  let data = current ?? (last?.identity === identity ? last.data : undefined);
  if (data === undefined) {
    const previous = client
      .getQueryCache()
      .findAll({ queryKey })
      .filter(({ state }) => state.data !== undefined)
      .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)[0];
    data = previous?.state.data as T | undefined;
  }
  if (data !== undefined && (last?.identity !== identity || last.data !== data)) setLast({ identity, data });
  return data;
}

/** The commit message git expects: the title, then a blank line and the body when there is one. */
export function commitMessage(title: string, body: string): string {
  return body.trim() ? `${title.trim()}\n\n${body.trim()}` : title.trim();
}

/** The paths from `from` to `to` in list order, both included; just `to` when `from` is not listed. */
export function pathRange(paths: string[], from: string | null, to: string): string[] {
  const start = from === null ? -1 : paths.indexOf(from);
  const end = paths.indexOf(to);
  if (end === -1) return [];
  if (start === -1) return [to];
  return paths.slice(Math.min(start, end), Math.max(start, end) + 1);
}

/**
 * The paths that will be committed but were not in the list when it was last looked over (`known`):
 * a file a tool wrote while the form was open. None before the list was first read.
 */
export function addedSince(known: Set<string> | null, chosen: string[]): string[] {
  return known ? chosen.filter((path) => !known.has(path)) : [];
}

/**
 * Check or uncheck `paths` together: when every one is included they are all left out, otherwise
 * they are all included. Returns the new set of left out paths.
 */
export function toggleIncluded(excluded: Set<string>, paths: string[]): Set<string> {
  const next = new Set(excluded);
  const leaveOut = paths.every((path) => !excluded.has(path));
  for (const path of paths) {
    if (leaveOut) next.add(path);
    else next.delete(path);
  }
  return next;
}

/** The last part of a path; an untracked folder keeps its name. */
function baseName(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() ?? path;
}

/** The most files a suggested title names. */
const MAX_TITLE_FILES = 3;

/** Use the original name when the destination of a staged rename was deleted. */
function changedPath(file: FileChange): string {
  return file.kind === "deleted" ? (file.from ?? file.path) : file.path;
}

/**
 * The title suggested when one to three files are committed, like "Update README.md" or
 * "Add a.ts, b.ts", used when the title is left empty. Files that changed in different ways are all
 * "Update"d. Null for none, more than three, a conflicted one, and, among several, a rename or two
 * files with the same name.
 */
export function suggestedTitle(files: FileChange[]): string | null {
  const [file] = files;
  if (!file || files.length > MAX_TITLE_FILES || files.some((each) => each.kind === "conflicted")) return null;
  if (files.length > 1) {
    const names = files.map((each) => baseName(changedPath(each)));
    if (files.some((each) => each.kind === "renamed") || new Set(names).size !== names.length) return null;
    const verb = (kind: FileChange["kind"]) =>
      kind === "added" || kind === "untracked" ? "Add" : kind === "deleted" ? "Remove" : "Update";
    const first = verb(file.kind);
    const same = files.every((each) => verb(each.kind) === first);
    return `${same ? first : "Update"} ${names.join(", ")}`;
  }
  const name = baseName(changedPath(file));
  switch (file.kind) {
    case "modified":
      return `Update ${name}`;
    case "added":
    case "untracked":
      return `Add ${name}`;
    case "deleted":
      return `Remove ${name}`;
    case "renamed":
      return `Rename ${file.from ? baseName(file.from) : name} to ${name}`;
    case "conflicted":
      return null;
  }
}

/**
 * A patch of one or more files, each drawn on its own; a very long patch waits for a click.
 * `name` labels a one-file patch whose header names no file.
 */
export function PatchView({
  patch,
  name,
  diffStyle,
  onOpenLine,
  line,
}: {
  patch: string;
  name: string;
  diffStyle: DiffStyle;
  /** A line of the new side of the file `name` to mark and scroll to. */
  line?: number;
  /** Open a file of the patch at a line of its new side, when its line number is clicked. */
  onOpenLine?: (file: string, line: number) => void;
}) {
  const [showLarge, setShowLarge] = useState(false);
  // one patch per file: the viewer draws the first file of a patch only
  const patches = useMemo(() => patch.split(/^(?=diff --git )/m).filter((part) => part.includes("@@")), [patch]);

  if (patches.length === 0) {
    return (
      <p className="p-3 text-sm text-muted-foreground">No text changes to show (a binary file or a mode change).</p>
    );
  }
  const lines = patches.reduce((sum, part) => sum + part.split("\n").length, 0);
  if (lines > LARGE_DIFF_LINES && !showLarge) {
    return (
      <div className="space-y-2 p-3 text-sm text-muted-foreground">
        <p>This diff has {lines.toLocaleString()} lines.</p>
        <Button variant="outline" size="sm" onClick={() => setShowLarge(true)}>
          Show it anyway
        </Button>
      </div>
    );
  }
  return (
    <div className="divide-y">
      {patches.map((part) => {
        const partName = /^diff --git a\/.* b\/(.*)$/m.exec(part)?.[1] ?? name;
        return (
          <div key={partName}>
            {patches.length > 1 && <p className="bg-muted/40 px-3 py-1 font-mono text-xs">{partName}</p>}
            <PatchPart
              patch={part}
              file={partName}
              diffStyle={diffStyle}
              onOpenLine={onOpenLine}
              line={partName === name ? line : undefined}
            />
          </div>
        );
      })}
    </div>
  );
}

/** One file of a patch; keeps its line handler stable so the viewer does not redraw on every render. */
function PatchPart({
  patch,
  file,
  diffStyle,
  onOpenLine,
  line,
}: {
  patch: string;
  file: string;
  diffStyle: DiffStyle;
  onOpenLine?: (file: string, line: number) => void;
  line?: number;
}) {
  const latest = useRef(onOpenLine);
  latest.current = onOpenLine;
  const open = useCallback((line: number) => latest.current?.(file, line), [file]);
  return (
    <Diff
      patch={patch}
      threads={NO_THREADS}
      diffStyle={diffStyle}
      now={0}
      onOpenLine={onOpenLine ? open : undefined}
      line={line}
    />
  );
}

/**
 * How many times the window got the focus back. A file edited again elsewhere leaves the stamp as it
 * was, so the file list and diff are read again when the user returns.
 */
export function useFocusCount(): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const bump = () => setCount((value) => value + 1);
    window.addEventListener("focus", bump);
    return () => window.removeEventListener("focus", bump);
  }, []);
  return count;
}

/** The diff of the file in focus; an untracked folder shows each of its files. */
function FileDiffView({
  path,
  file,
  stamp,
  diffStyle,
  line,
}: {
  path: string;
  file: FileChange;
  stamp: string;
  diffStyle: DiffStyle;
  line?: number;
}) {
  const isNew = file.kind === "untracked" || file.kind === "added";
  return (
    <RichDiff
      file={file.path}
      before={isNew ? null : worktreeBlobUrl(path, file.path, "before", undefined, stamp)}
      after={file.kind === "deleted" ? null : worktreeBlobUrl(path, file.path, "after", undefined, stamp)}
      text={() => <TextDiffView path={path} file={file} stamp={stamp} diffStyle={diffStyle} line={line} />}
    />
  );
}

function TextDiffView({
  path,
  file,
  stamp,
  diffStyle,
  line,
}: {
  path: string;
  file: FileChange;
  stamp: string;
  diffStyle: DiffStyle;
  line?: number;
}) {
  const diff = useFileDiff(path, file.path, stamp);
  const shown = useLastGoodRead(["file-diff", path, file.path], diff.data);
  if (!shown && diff.isLoading) return <p className="p-3 text-sm text-muted-foreground">Reading diff</p>;
  return (
    <>
      <ErrorText error={diff.error} className="p-3" />
      {shown && (!diff.data || diff.error) && <p className="px-3 py-1 text-xs text-warn">Showing cached diff</p>}
      {shown && (
        <PatchView
          patch={shown.patch}
          name={file.path}
          diffStyle={diffStyle}
          line={line}
          onOpenLine={(name, at) =>
            openAtLine(path, name, at).catch((error: unknown) =>
              window.alert(`Could not open the editor: ${error instanceof Error ? error.message : String(error)}`),
            )
          }
        />
      )}
    </>
  );
}

const FINDING_TONE: Record<ReviewFinding["kind"], string> = {
  bug: "text-bad",
  secret: "text-bad",
  debug: "text-warn",
  todo: "text-warn",
  other: "text-muted-foreground",
};

/** What an AI review found; each finding opens its file's diff at its line. */
function ReviewFindings({
  review,
  onOpen,
}: {
  review: { data?: CommitReview; error: unknown; isPending: boolean };
  onOpen: (file: string, line?: number) => void;
}) {
  if (review.isPending) return <p className="text-xs text-muted-foreground">Reviewing</p>;
  if (review.error) return <ErrorText error={review.error} history />;
  if (!review.data) return null;
  const { findings, provider } = review.data;
  if (findings.length === 0)
    return <p className="text-xs text-muted-foreground">{provider} found nothing to point out.</p>;
  return (
    <div className="space-y-1">
      <p className="text-xs text-muted-foreground">
        {provider} points out {findings.length} thing{findings.length === 1 ? "" : "s"}; commit when you are happy:
      </p>
      <ul className="max-h-40 space-y-0.5 overflow-y-auto">
        {findings.map((finding) => (
          <li key={`${finding.file}:${finding.line}:${finding.message}`}>
            <button
              type="button"
              onClick={() => onOpen(finding.file, finding.line ?? undefined)}
              className="w-full rounded px-1 text-left text-xs hover:bg-muted/50"
            >
              <span className={cn("font-medium", FINDING_TONE[finding.kind])}>{finding.kind}</span>{" "}
              <span className="font-mono text-muted-foreground">
                {finding.file}
                {finding.line ? `:${finding.line}` : ""}
              </span>{" "}
              {finding.message}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

interface OperationSelection {
  files: string[];
  head: WorktreeState["head"];
  branch: WorktreeState["branch"];
}

/** The current or last commit or hook operation shown in the worktree row. */
export type WorktreeOperation =
  | { kind: "running" }
  | ({ kind: "committed"; push: boolean; pull?: CreatedPull | null } & OperationSelection)
  | ({ kind: "commit-failed"; error: Error } & OperationSelection)
  | ({ kind: "push-failed"; error: Error; localCommit?: CommitCheckout } & OperationSelection)
  | ({ kind: "pull-failed"; error: Error } & OperationSelection)
  | ({ kind: "hook-request-failed"; error: Error } & OperationSelection)
  | ({ kind: "hooks"; result: PreCommitResult } & OperationSelection);

export function WorktreeChanges({
  worktree,
  canPush,
  pullBase,
  slug,
  onOperation,
  renderConflictHelp,
}: {
  worktree: WorktreeState;
  /** The repo has a remote to push to. */
  canPush: boolean;
  /** The branch a pull request would go into; missing when the branch cannot have one. */
  pullBase?: string;
  /** The repo on GitHub, whose issues and pull requests "#" in the description lists. */
  slug: string | null;
  onOperation: (operation: WorktreeOperation | null) => void;
  /** Show the conflict banner, with paths only when the file list is fresh. */
  renderConflictHelp?: (files?: string[]) => ReactNode;
}) {
  const stamp = `${worktree.head}:${worktree.changed}:${worktree.untracked}:${worktree.conflicted}`;
  const listId = useId();
  const focusCount = useFocusCount();
  // A new key starts a fresh read even when the first request is still in flight.
  const changes = useChanges(worktree.path, focusCount ? `${stamp}:${listId}:${focusCount}` : stamp);
  const [diffRefresh, setDiffRefresh] = useState(0);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  /** The files of the list as the user last saw it: on its first read, and after a notice is dismissed. */
  const [known, setKnown] = useState<Set<string> | null>(null);
  const [filter, setFilter] = useState("");
  const [focused, setFocused] = useState<string | null>(null);
  /** Files picked in the list with Shift or Cmd/Ctrl, which Space and Enter check or uncheck together. */
  const [selected, setSelected] = useState<Set<string>>(new Set());
  /** Where a Shift range starts: the file picked last without Shift. */
  const [anchor, setAnchor] = useState<string | null>(null);
  /** Open a changed file in the editor; a deleted file or an untracked folder has nothing to open. */
  const openFile = (file: FileChange) => {
    if (file.kind === "deleted" || file.path.endsWith("/")) return;
    openAtLine(worktree.path, file.path, 1).catch((error: unknown) =>
      showToast("error", `Could not open the editor: ${error instanceof Error ? error.message : String(error)}`),
    );
  };
  // kept while another tab or page is shown, and after an AI draft fills them in
  const draftKey = worktreeDraftKey("commit", worktree.path);
  const [title, setTitle, titleRestored] = useTextDraft(`${draftKey}:title`);
  const [body, setBody, bodyRestored] = useTextDraft(`${draftKey}:body`);
  const [diffStyle, setDiffStyle] = useDiffStyle();
  /** The line of the focused file a review finding points at. */
  const [line, setLine] = useState<number | undefined>(undefined);

  const currentFiles = changes.isPlaceholderData ? undefined : changes.data;
  const shownFiles = useLastGoodRead(["changes", worktree.path], currentFiles);
  const files = shownFiles ?? [];
  const needle = filter.trim().toLowerCase();
  const visible = files.filter((file) => !needle || changedPath(file).toLowerCase().includes(needle));
  const chosen = files.filter((file) => !excluded.has(file.path));
  const chosenPaths = chosen.map((file) => file.path);
  const selection = { files: chosenPaths, head: worktree.head, branch: worktree.branch };
  // a file that turned up while the form was open is included like any other, so it is pointed out
  const added = addedSince(known, chosenPaths);
  useEffect(() => {
    if (!known && shownFiles) setKnown(new Set(shownFiles.map((file) => file.path)));
  }, [known, shownFiles]);
  const open = files.find((file) => file.path === focused) ?? visible[0] ?? null;
  const conflicted = files.some((file) => file.kind === "conflicted");
  const allVisibleChosen = visible.length > 0 && visible.every((file) => !excluded.has(file.path));
  const visiblePaths = visible.map((file) => file.path);
  const selectedVisible = visible.filter((file) => selected.has(file.path));
  // what Space, Enter and a checkbox of the selection act on: the selection, or else the file shown
  const targets = (selectedVisible.length > 0 ? selectedVisible : open ? [open] : [])
    .filter((file) => file.kind !== "conflicted")
    .map((file) => file.path);
  const highlighted = (path: string) => (selectedVisible.length > 0 ? selected.has(path) : open?.path === path);
  const openIndex = open ? visiblePaths.indexOf(open.path) : -1;
  const hint = suggestedTitle(chosen);
  const effectiveTitle = title.trim() || hint || "";

  const clearCommittedForm = () => {
    setTitle("");
    setBody("");
    setExcluded(new Set());
    setKnown(null);
    setFocused(null);
    setSelected(new Set());
    setAnchor(null);
    review.reset();
  };
  const save = useMutation({
    onMutate: () => onOperation({ kind: "running" }),
    mutationFn: ({ push, pull, files, branch }: OperationSelection & { push: boolean; pull?: string }) => {
      const count = `${files.length} file${files.length === 1 ? "" : "s"}`;
      const where = branch ? ` on ${branch}` : "";
      return tracked(
        () =>
          post<{ pull: CreatedPull | null }>("/api/git/commit", {
            path: worktree.path,
            files,
            message: commitMessage(effectiveTitle, body),
            push,
            // the pull request takes the commit's title and description
            ...(pull ? { pull: { base: pull, title: effectiveTitle.trim(), body: body.trim() } } : {}),
          }),
        pull
          ? `Committing ${count}${where}, pushing and opening a pull request`
          : push
            ? `Committing and pushing ${count}${where}`
            : `Committing ${count}${where}`,
        (result) =>
          result.pull
            ? `Committed and pushed ${count}${where}, ${result.pull.existing ? "found" : "opened"} #${result.pull.number}`
            : push
              ? `Committed and pushed ${count}${where}`
              : `Committed ${count}${where}`,
        { history: true },
      );
    },
    onSuccess: (result, { files, head, branch, push }) => {
      clearCommittedForm();
      onOperation({ kind: "committed", files, head, branch, push, pull: result.pull });
    },
    onError: (error, { files, head, branch }) => {
      if (error instanceof RequestError && error.step === "pull") {
        // committed and pushed; only the pull request is left, from the row's "Create pull request"
        clearCommittedForm();
        onOperation({ kind: "pull-failed", error, files, head, branch });
      } else if (error instanceof RequestError && error.step === "push") {
        clearCommittedForm();
        const { localCommit } = error;
        onOperation({
          kind: "push-failed",
          error,
          files,
          head,
          branch: localCommit ? localCommit.branch : branch,
          localCommit,
        });
      } else {
        onOperation({ kind: "commit-failed", error, files, head, branch });
      }
    },
    // a failed push after a successful commit leaves fewer files to show
    onSettled: () => changes.refetch(),
  });
  const hooks = useMutation({
    onMutate: () => onOperation({ kind: "running" }),
    mutationFn: ({ files }: OperationSelection) =>
      tracked(
        () => post<PreCommitResult>("/api/git/pre-commit", { path: worktree.path, files }),
        "Running pre-commit hooks",
        ({ error }) =>
          error === null ? "Pre-commit hooks passed" : { kind: "error", message: "Pre-commit hooks failed" },
        { history: true },
      ),
    onSuccess: (result, selection) => onOperation({ kind: "hooks", result, ...selection }),
    onError: (error, submitted) => onOperation({ kind: "hook-request-failed", error, ...submitted }),
    onSettled: () => {
      setDiffRefresh((count) => count + 1);
      return changes.refetch();
    },
  });
  const config = useConfig();
  const aiOn = config !== undefined && commitChoice(config).provider !== "none";
  const form = useRef<HTMLDivElement>(null);
  const { flashing, flash, clear } = useAiFlash();
  const draft = useMutation({
    onMutate: () => clear("draft"),
    mutationFn: () =>
      post<CommitDraft>("/api/git/commit-message", { path: worktree.path, files: chosen.map((file) => file.path) }),
    onSuccess: (message) => {
      flash("draft");
      setTitle(message.title);
      setBody(message.body);
    },
  });
  const revision = JSON.stringify([
    worktree.branch,
    stamp,
    focusCount,
    diffRefresh,
    changes.dataUpdatedAt,
    chosenPaths,
  ]);
  const review = useMutation({
    mutationFn: ({ files }: { files: string[]; revision: string }) =>
      post<CommitReview>("/api/git/review", { path: worktree.path, files }),
  });
  const focus = (path: string, at?: number) => {
    setFocused(path);
    setLine(at);
    setSelected(new Set([path]));
    setAnchor(path);
  };
  /**
   * Show a file and pick it: alone, added to or taken from the selection (`add`, Cmd/Ctrl), or
   * with every file from the anchor to it (`range`, Shift).
   */
  const pick = (path: string, { range, add }: { range: boolean; add: boolean }) => {
    setFocused(path);
    setLine(undefined);
    if (range) {
      setSelected(new Set(pathRange(visiblePaths, anchor ?? open?.path ?? null, path)));
      return;
    }
    setAnchor(path);
    if (!add) {
      setSelected(new Set([path]));
      return;
    }
    // the file shown counts as picked when nothing is picked yet
    const next = new Set(
      selectedVisible.length > 0 ? selectedVisible.map((file) => file.path) : open ? [open.path] : [],
    );
    if (!next.delete(path)) next.add(path);
    setSelected(next);
  };
  const rowId = (index: number) => `${listId}-${index}`;
  const onListKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const mod = event.metaKey || event.ctrlKey;
    const moveTo = (index: number) => {
      const path = visiblePaths[index];
      if (path === undefined) return;
      pick(path, { range: event.shiftKey, add: false });
      requestAnimationFrame(() => document.getElementById(rowId(index))?.scrollIntoView({ block: "nearest" }));
    };
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      moveTo(stepRow(visiblePaths.length, openIndex, event.key === "ArrowDown" ? 1 : -1));
    } else if (event.key === "Home") moveTo(0);
    else if (event.key === "End") moveTo(visiblePaths.length - 1);
    else if ((event.key === " " || event.key === "Enter") && !mod) {
      setExcluded((old) => toggleIncluded(old, targets));
    } else if (event.key === "a" && mod) {
      setSelected(new Set(visiblePaths));
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };
  const hasFreshFiles = currentFiles !== undefined && !changes.error && changes.fetchStatus === "idle";
  const canRunHooks = chosen.length > 0 && !conflicted && !save.isPending && !hooks.isPending && hasFreshFiles;
  const ready = canRunHooks && !draft.isPending && effectiveTitle !== "";
  const canDraft = aiOn && chosen.length > 0 && !draft.isPending && !save.isPending && hasFreshFiles;
  // with several worktrees open, the shortcut writes for the one holding the focus, else the first
  useShortcut("writeCommitMessage", () => {
    const forms = [...document.querySelectorAll("[data-commit-form]")];
    const target = forms.find((element) => element.contains(document.activeElement)) ?? forms[0];
    if (target === form.current && canDraft) draft.mutate();
  });

  // a checkbox of a picked file checks or unchecks every picked file, as Space does
  const toggle = (path: string) =>
    setExcluded((old) => toggleIncluded(old, selectedVisible.length > 1 && selected.has(path) ? targets : [path]));
  const toggleVisible = () =>
    setExcluded((old) => {
      const next = new Set(old);
      for (const file of visible) {
        if (allVisibleChosen) next.add(file.path);
        else next.delete(file.path);
      }
      return next;
    });

  const readStatus = (
    <>
      <ErrorText error={changes.error} />
      {shownFiles && !hasFreshFiles && <p className="text-xs text-warn">Showing cached file list</p>}
    </>
  );
  const conflictHelp = renderConflictHelp?.(
    hasFreshFiles ? currentFiles.filter((file) => file.kind === "conflicted").map((file) => file.path) : undefined,
  );
  if (files.length === 0) {
    return (
      <>
        {conflictHelp}
        {!shownFiles && changes.isLoading ? (
          <p className="text-sm text-muted-foreground">Reading changes</p>
        ) : (
          readStatus
        )}
      </>
    );
  }

  const changesForm = (
    <div
      ref={form}
      data-commit-form
      className="grid overflow-hidden rounded-lg border bg-card md:grid-cols-[min(calc(var(--file-list-width)+2rem),50%)_minmax(0,1fr)]"
    >
      <div className="flex min-w-0 flex-col border-b md:border-r md:border-b-0">
        <div className="space-y-2 border-b p-2">
          {readStatus}
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder="Filter files"
              aria-label="Filter changed files"
              className="pl-8 pointer-coarse:h-11"
            />
          </div>
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={allVisibleChosen}
              disabled={visible.length === 0}
              onChange={toggleVisible}
            />
            {chosen.length} of {files.length} files to commit
          </label>
        </div>
        <div
          role="listbox"
          aria-label="Changed files"
          aria-multiselectable
          aria-activedescendant={openIndex >= 0 ? rowId(openIndex) : undefined}
          tabIndex={0}
          title="Arrows move, Shift or Cmd/Ctrl picks several, Space or Enter checks or unchecks the picked files, double-click opens a file in the editor"
          onKeyDown={onListKey}
          className="flex-auto overflow-y-auto py-1 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          {/* Cap the rows' contribution to the panel height while letting the listbox fill the available space. */}
          <div className="max-h-80">
            {visible.map((file, index) => (
              // biome-ignore lint/a11y/useKeyWithClickEvents: keys are handled by the list, which holds the focus
              <div
                key={file.path}
                id={rowId(index)}
                role="option"
                aria-selected={highlighted(file.path)}
                tabIndex={-1}
                onClick={(event) => {
                  pick(file.path, { range: event.shiftKey, add: event.metaKey || event.ctrlKey });
                  event.currentTarget.closest<HTMLElement>('[role="listbox"]')?.focus();
                }}
                onDoubleClick={() => openFile(file)}
                className={cn(
                  "flex cursor-default items-center gap-2 px-2 select-none hover:bg-muted/50",
                  highlighted(file.path) && "bg-muted",
                  open?.path === file.path &&
                    "bg-[color-mix(in_oklab,var(--muted),var(--foreground)_10%)] hover:bg-[color-mix(in_oklab,var(--muted),var(--foreground)_10%)]",
                )}
              >
                <input
                  type="checkbox"
                  tabIndex={-1}
                  aria-label={`Include ${changedPath(file)}`}
                  checked={!excluded.has(file.path)}
                  disabled={file.kind === "conflicted"}
                  onClick={(event) => event.stopPropagation()}
                  onChange={() => toggle(file.path)}
                />
                <span
                  className="flex min-w-0 flex-1 items-center gap-2 py-1"
                  title={file.kind === "renamed" && file.from ? `${file.from} to ${file.path}` : changedPath(file)}
                >
                  <span
                    role="img"
                    aria-label={file.kind}
                    className={cn("w-3 shrink-0 text-center font-mono text-xs", KIND[file.kind].className)}
                  >
                    {KIND[file.kind].letter}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-xs" dir="rtl">
                    {/* rtl keeps the file name visible and cuts the folders instead */}
                    <bdi>{changedPath(file)}</bdi>
                  </span>
                </span>
              </div>
            ))}
            {visible.length === 0 && <p className="px-3 py-2 text-xs text-muted-foreground">No files match.</p>}
          </div>
        </div>
        <div className="space-y-2 border-t p-2">
          {conflicted && worktree.conflicted === 0 && (
            <p className="text-xs text-bad">This worktree has conflicts. Resolve them in your editor first.</p>
          )}
          {added.length > 0 && (
            <p className="text-xs text-warn" role="status">
              {added.length === 1 ? "1 file was" : `${added.length} files were`} added since you opened this list and{" "}
              {added.length === 1 ? "is" : "are"} included: {added.slice(0, 3).join(", ")}
              {added.length > 3 && ` and ${added.length - 3} more`}.{" "}
              <button
                type="button"
                className="underline"
                onClick={() => setKnown(new Set(files.map((file) => file.path)))}
              >
                OK
              </button>{" "}
              <button
                type="button"
                className="underline"
                onClick={() => {
                  setExcluded((old) => new Set([...old, ...added]));
                  setKnown(new Set(files.map((file) => file.path)));
                }}
              >
                Leave out
              </button>
            </p>
          )}
          <RestoredDraft
            restored={save.isPending ? null : (titleRestored ?? bodyRestored)}
            onDiscard={() => {
              setTitle("");
              setBody("");
            }}
          />
          <Input
            data-draft-key={`${draftKey}:title`}
            value={title}
            className={draft.isPending ? "ai-writing" : flashing.has("draft") ? "ai-written" : undefined}
            disabled={save.isPending}
            onChange={(event) => setTitle(event.target.value)}
            placeholder={hint ?? "Commit title"}
            aria-label="Commit title"
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && ready)
                save.mutate({ ...selection, push: false });
            }}
          />
          <MentionTextarea
            data-draft-key={`${draftKey}:body`}
            slug={slug}
            className={cn(TEXTAREA, "min-h-28", draft.isPending ? "ai-writing" : flashing.has("draft") && "ai-written")}
            value={body}
            disabled={save.isPending}
            onChange={setBody}
            placeholder="Description (optional)"
            aria-label="Commit description"
          />
          {hasFreshFiles && review.variables?.revision === revision && (
            <ReviewFindings review={review} onOpen={focus} />
          )}
          <ErrorText error={draft.error} history />
          <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
            {aiOn && config && (
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={!canDraft}
                aria-label="Write the commit message with AI"
                title={`Write the title and description with AI from the diff of the selected files${shortcutHint(config.shortcuts.writeCommitMessage)}`}
                onClick={() => draft.mutate()}
              >
                <Sparkles className={cn(draft.isPending && "animate-pulse")} />
              </Button>
            )}
            {aiOn && config && (
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={chosen.length === 0 || review.isPending || !hasFreshFiles}
                aria-label="Review the changes with AI"
                title={`Review the selected files with ${AI_PROVIDERS[commitChoice(config).provider]} before committing: likely bugs, secrets, debug output, TODOs. Never blocks the commit`}
                onClick={() => review.mutate({ files: chosenPaths, revision })}
              >
                <ScanSearch className={cn(review.isPending && "animate-pulse")} />
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon-sm"
              className="mr-auto"
              disabled={!canRunHooks}
              aria-label={hooks.isPending ? "Running pre-commit hooks" : "Run pre-commit hooks"}
              title="Run pre-commit hooks on the selected files. Hooks can apply fixes to the working tree."
              onClick={() => hooks.mutate(selection)}
            >
              <FishingHook className={cn(hooks.isPending && "animate-pulse")} />
            </Button>
            {canPush && worktree.branch && (
              <div className="flex shrink-0">
                <Button
                  variant="outline"
                  size="sm"
                  className={cn("px-1.5", pullBase && "rounded-r-none")}
                  disabled={!ready}
                  onClick={() => save.mutate({ ...selection, push: true })}
                >
                  Commit &amp; push
                </Button>
                {pullBase && (
                  <DropdownMenu.Root>
                    <DropdownMenu.Trigger asChild>
                      <Button
                        variant="outline"
                        size="icon-sm"
                        className="w-6 rounded-l-none border-l-0"
                        disabled={!ready}
                        aria-label="More commit actions"
                      >
                        <ChevronDown />
                      </Button>
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                      <DropdownMenu.Content align="end" sideOffset={4} className={MENU}>
                        <DropdownMenu.Item
                          className={cn(MENU_ITEM, "data-disabled:opacity-50")}
                          disabled={!ready}
                          onSelect={() => save.mutate({ ...selection, push: true, pull: pullBase })}
                        >
                          Commit, push &amp; open PR into {pullBase}
                        </DropdownMenu.Item>
                      </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Root>
                )}
              </div>
            )}
            <Button
              size="sm"
              className="px-1.5"
              disabled={!ready}
              onClick={() => save.mutate({ ...selection, push: false })}
              title="Commit (Cmd+Enter in the title)"
            >
              {save.isPending ? "Committing" : `Commit ${chosen.length} file${chosen.length === 1 ? "" : "s"}`}
            </Button>
          </div>
        </div>
      </div>
      <div className="max-h-[40rem] min-w-0 overflow-auto">
        {open ? (
          <>
            <div className="sticky top-0 z-10 flex items-center gap-2 border-b bg-card px-3 py-1">
              <p className="min-w-0 flex-1 truncate font-mono text-xs" title={open.path}>
                {open.from && <span className="text-muted-foreground">{open.from} to </span>}
                {open.path}
              </p>
              <span className="hidden text-xs text-muted-foreground lg:inline" title="The file opens as it is now">
                line numbers open the editor
              </span>
              <Segmented label="Diff layout" value={diffStyle} options={DIFF_STYLE_OPTIONS} onChange={setDiffStyle} />
            </div>
            <FileDiffView
              key={open.path}
              path={worktree.path}
              file={open}
              stamp={`${stamp}:${focusCount + diffRefresh}`}
              diffStyle={diffStyle}
              line={open.path === focused ? line : undefined}
            />
          </>
        ) : (
          <p className="p-3 text-sm text-muted-foreground">Pick a file to see its diff.</p>
        )}
      </div>
    </div>
  );
  return (
    <>
      {conflictHelp}
      {changesForm}
    </>
  );
}

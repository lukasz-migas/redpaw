/**
 * The uncommitted changes of one worktree on the repo page: a filterable file list, the diff of the
 * file in focus, and a commit form with title and body. Files are committed whole.
 */

import { useMutation } from "@tanstack/react-query";
import { Search, Sparkles } from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { commitChoice } from "../../shared/ai.ts";
import type { CommitDraft, FileChange, PullThread, WorktreeState } from "../../shared/types.ts";
import { openAtLine, post, useChanges, useConfig, useFileDiff, worktreeImageUrl } from "../api.ts";
import { shortcutHint, useShortcut } from "../shortcuts.ts";
import { Diff, type DiffStyle } from "./Diff.tsx";
import { ErrorText, TEXTAREA } from "./form.tsx";
import { PictureOrText } from "./ImageDiff.tsx";

export const KIND: Record<FileChange["kind"], { letter: string; className: string }> = {
  modified: { letter: "M", className: "text-amber-500" },
  added: { letter: "A", className: "text-emerald-500" },
  deleted: { letter: "D", className: "text-red-500" },
  renamed: { letter: "R", className: "text-sky-500" },
  untracked: { letter: "?", className: "text-emerald-500" },
  conflicted: { letter: "!", className: "text-red-500" },
};

/** Diffs longer than this wait for a click, so a generated file does not freeze the page. */
const LARGE_DIFF_LINES = 3000;
const NO_THREADS: PullThread[] = [];
export const DIFF_STYLES: DiffStyle[] = ["unified", "split"];

/** The commit message git expects: the title, then a blank line and the body when there is one. */
export function commitMessage(title: string, body: string): string {
  return body.trim() ? `${title.trim()}\n\n${body.trim()}` : title.trim();
}

/** The last part of a path; an untracked folder keeps its name. */
function baseName(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() ?? path;
}

/**
 * The title suggested when exactly one file is committed, like "Update README.md", used when the
 * title is left empty. Null for several files or a conflicted one.
 */
export function suggestedTitle(files: FileChange[]): string | null {
  const [file] = files;
  if (files.length !== 1 || !file) return null;
  const name = baseName(file.path);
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
}: {
  patch: string;
  name: string;
  diffStyle: DiffStyle;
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
            <PatchPart patch={part} file={partName} diffStyle={diffStyle} onOpenLine={onOpenLine} />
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
}: {
  patch: string;
  file: string;
  diffStyle: DiffStyle;
  onOpenLine?: (file: string, line: number) => void;
}) {
  const latest = useRef(onOpenLine);
  latest.current = onOpenLine;
  const open = useCallback((line: number) => latest.current?.(file, line), [file]);
  return (
    <Diff patch={patch} threads={NO_THREADS} diffStyle={diffStyle} now={0} onOpenLine={onOpenLine ? open : undefined} />
  );
}

/** The diff of the file in focus; an untracked folder shows each of its files. */
function FileDiffView({
  path,
  file,
  stamp,
  diffStyle,
}: {
  path: string;
  file: FileChange;
  stamp: string;
  diffStyle: DiffStyle;
}) {
  const isNew = file.kind === "untracked" || file.kind === "added";
  return (
    <PictureOrText
      file={file.path}
      before={isNew ? null : worktreeImageUrl(path, file.path, "before", undefined, stamp)}
      after={file.kind === "deleted" ? null : worktreeImageUrl(path, file.path, "after", undefined, stamp)}
      text={() => <TextDiffView path={path} file={file} stamp={stamp} diffStyle={diffStyle} />}
    />
  );
}

function TextDiffView({
  path,
  file,
  stamp,
  diffStyle,
}: {
  path: string;
  file: FileChange;
  stamp: string;
  diffStyle: DiffStyle;
}) {
  const diff = useFileDiff(path, file.path, stamp);
  if (diff.isLoading) return <p className="p-3 text-sm text-muted-foreground">Reading diff</p>;
  if (diff.error) return <ErrorText error={diff.error} className="p-3" />;
  return (
    <PatchView
      patch={diff.data?.patch ?? ""}
      name={file.path}
      diffStyle={diffStyle}
      onOpenLine={(name, line) =>
        openAtLine(path, name, line).catch((error: unknown) =>
          window.alert(`Could not open the editor: ${error instanceof Error ? error.message : String(error)}`),
        )
      }
    />
  );
}

export function WorktreeChanges({
  worktree,
  canPush,
}: {
  worktree: WorktreeState;
  /** The repo has a remote to push to. */
  canPush: boolean;
}) {
  const stamp = `${worktree.head}:${worktree.changed}:${worktree.untracked}:${worktree.conflicted}`;
  const changes = useChanges(worktree.path, stamp);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [focused, setFocused] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [diffStyle, setDiffStyle] = useState<DiffStyle>("unified");

  const files = changes.data ?? [];
  const needle = filter.trim().toLowerCase();
  const visible = files.filter((file) => !needle || file.path.toLowerCase().includes(needle));
  const chosen = files.filter((file) => !excluded.has(file.path));
  const open = files.find((file) => file.path === focused) ?? visible[0] ?? null;
  const conflicted = files.some((file) => file.kind === "conflicted");
  const allVisibleChosen = visible.length > 0 && visible.every((file) => !excluded.has(file.path));
  const hint = suggestedTitle(chosen);
  const effectiveTitle = title.trim() || hint || "";

  const save = useMutation({
    mutationFn: (push: boolean) =>
      post("/api/git/commit", {
        path: worktree.path,
        files: chosen.map((file) => file.path),
        message: commitMessage(effectiveTitle, body),
        push,
      }),
    onSuccess: () => {
      setTitle("");
      setBody("");
      setExcluded(new Set());
      setFocused(null);
    },
    // a failed push after a successful commit leaves fewer files to show
    onSettled: () => changes.refetch(),
  });
  const config = useConfig();
  const aiOn = config !== undefined && commitChoice(config).provider !== "none";
  const form = useRef<HTMLDivElement>(null);
  const draft = useMutation({
    mutationFn: () =>
      post<CommitDraft>("/api/git/commit-message", { path: worktree.path, files: chosen.map((file) => file.path) }),
    onSuccess: (message) => {
      setTitle(message.title);
      setBody(message.body);
    },
  });
  const ready = chosen.length > 0 && effectiveTitle !== "" && !conflicted && !save.isPending;
  const canDraft = aiOn && chosen.length > 0 && !draft.isPending && !save.isPending;
  // with several worktrees open, the shortcut writes for the one holding the focus, else the first
  useShortcut("writeCommitMessage", () => {
    const forms = [...document.querySelectorAll("[data-commit-form]")];
    const target = forms.find((element) => element.contains(document.activeElement)) ?? forms[0];
    if (target === form.current && canDraft) draft.mutate();
  });

  const toggle = (path: string) =>
    setExcluded((old) => {
      const next = new Set(old);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  const toggleVisible = () =>
    setExcluded((old) => {
      const next = new Set(old);
      for (const file of visible) {
        if (allVisibleChosen) next.add(file.path);
        else next.delete(file.path);
      }
      return next;
    });

  if (changes.isLoading) return <p className="text-sm text-muted-foreground">Reading changes</p>;
  if (changes.error) return <ErrorText error={changes.error} />;
  if (files.length === 0) return null;

  return (
    <div
      ref={form}
      data-commit-form
      className="grid overflow-hidden rounded-lg border bg-card md:grid-cols-[min(var(--file-list-width),50%)_minmax(0,1fr)]"
    >
      <div className="flex min-w-0 flex-col border-b md:border-r md:border-b-0">
        <div className="space-y-2 border-b p-2">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder="Filter files"
              aria-label="Filter changed files"
              className="h-7 pl-8"
            />
          </div>
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={allVisibleChosen}
              disabled={visible.length === 0}
              onChange={toggleVisible}
            />
            {chosen.length} of {files.length} files selected
          </label>
        </div>
        <ul className="max-h-80 overflow-y-auto py-1">
          {visible.map((file) => (
            <li
              key={file.path}
              className={cn("flex items-center gap-2 px-2 hover:bg-muted/50", open?.path === file.path && "bg-muted")}
            >
              <input
                type="checkbox"
                aria-label={`Include ${file.path}`}
                checked={!excluded.has(file.path)}
                disabled={file.kind === "conflicted"}
                onChange={() => toggle(file.path)}
              />
              <button
                type="button"
                onClick={() => setFocused(file.path)}
                className="flex min-w-0 flex-1 items-center gap-2 py-1 text-left outline-none focus-visible:underline"
                title={file.from ? `${file.from} to ${file.path}` : file.path}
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
                  <bdi>{file.path}</bdi>
                </span>
              </button>
            </li>
          ))}
          {visible.length === 0 && <li className="px-3 py-2 text-xs text-muted-foreground">No files match.</li>}
        </ul>
        <div className="mt-auto space-y-2 border-t p-2">
          {conflicted && (
            <p className="text-xs text-red-500">This worktree has conflicts. Resolve them in your editor first.</p>
          )}
          <Input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder={hint ?? "Commit title"}
            aria-label="Commit title"
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && ready) save.mutate(false);
            }}
          />
          <textarea
            className={cn(TEXTAREA, "min-h-28")}
            value={body}
            onChange={(event) => setBody(event.target.value)}
            placeholder="Description (optional)"
            aria-label="Commit description"
          />
          <ErrorText error={save.error ?? draft.error} />
          <div className="flex items-center justify-end gap-2">
            {aiOn && config && (
              <Button
                variant="ghost"
                size="icon-sm"
                className="mr-auto"
                disabled={!canDraft}
                aria-label="Write the commit message with AI"
                title={`Write the title and description with AI from the diff of the selected files${shortcutHint(config.shortcuts.writeCommitMessage)}`}
                onClick={() => draft.mutate()}
              >
                <Sparkles className={cn(draft.isPending && "animate-pulse")} />
              </Button>
            )}
            {canPush && worktree.branch && (
              <Button
                variant="outline"
                size="sm"
                className="min-w-0"
                disabled={!ready}
                onClick={() => save.mutate(true)}
              >
                Commit and push
              </Button>
            )}
            <Button
              size="sm"
              disabled={!ready}
              onClick={() => save.mutate(false)}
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
              {DIFF_STYLES.map((style) => (
                <Button
                  key={style}
                  variant={style === diffStyle ? "secondary" : "ghost"}
                  size="xs"
                  aria-pressed={style === diffStyle}
                  onClick={() => setDiffStyle(style)}
                >
                  {style === "split" ? "Side by side" : "Unified"}
                </Button>
              ))}
            </div>
            <FileDiffView key={open.path} path={worktree.path} file={open} stamp={stamp} diffStyle={diffStyle} />
          </>
        ) : (
          <p className="p-3 text-sm text-muted-foreground">Pick a file to see its diff.</p>
        )}
      </div>
    </div>
  );
}

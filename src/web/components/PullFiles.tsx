/**
 * The files a pull request changed: a list to jump through, a filter, and each file's diff with its
 * review threads and GitHub's "Viewed" mark.
 */

import { useMutation } from "@tanstack/react-query";
import {
  ChevronsDownUp,
  ChevronsUpDown,
  FileMinus,
  FilePen,
  FilePlus,
  FileSymlink,
  GitCommitHorizontal,
  GitCompareArrows,
  ImageIcon,
  MessageSquare,
  PanelLeft,
  Space,
  WrapText,
} from "lucide-react";
import { memo, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { cn } from "@/lib/utils";
import { filePatch, parsePatch, patchFits, patchSides } from "../../shared/diff.ts";
import { generatedKind, imageType } from "../../shared/files.ts";
import type { PullCommit, PullDetail, PullFile, PullThread } from "../../shared/types.ts";
import { post, pullBlobUrl, pullTextUrl, readText, useConfig, usePullChanges } from "../api.ts";
import { lineAt, type PullPlace, readPullPlace, rowOfLine, sameScope, savePullPlace } from "../pullPlace.ts";
import { currentRowItem, focusRow, moveRow } from "../rowNav.ts";
import { formatCombo, useShortcut } from "../shortcuts.ts";
import { DIFF_WHITESPACE, DIFF_WRAP, PULL_FILE_TREE, setSetting, useSetting } from "../theme.ts";
import { errorMessage, showToast } from "../toast.ts";
import { DIFF_STYLE_OPTIONS, Diff, type DiffStyle, Thread, useDiffStyle } from "./Diff.tsx";
import { FilterBox } from "./FilterBox.tsx";
import { ErrorText } from "./form.tsx";
import { type InlineReviewTarget, PullInlineReview, PullThreadActions } from "./PullInlineReview.tsx";
import { RichDiff } from "./RichDiff.tsx";
import { Section } from "./Section.tsx";
import { ShortcutKey } from "./ShortcutKey.tsx";

/**
 * Which changes the files list shows: all of the pull request, those since the viewer's last
 * review, or those of one of its commits.
 */
export type DiffScope = { kind: "all" } | { kind: "since" } | { kind: "commit"; sha: string };

/**
 * The commits since the viewer's last review, or null when there is no such range: never reviewed,
 * reviewed at the head, or the reviewed commit is not among the commits listed (the branch was
 * rewritten since, or it is older than the newest commits read).
 */
export function commitsSinceReview(pull: Pick<PullDetail, "reviewedSha" | "headSha" | "commits">): PullCommit[] | null {
  if (!pull.reviewedSha || pull.reviewedSha === pull.headSha) return null;
  const at = pull.commits.findIndex((commit) => commit.sha === pull.reviewedSha);
  return at < 0 ? null : pull.commits.slice(at + 1);
}

/** One shared empty list, so a file without threads gets the same array on every render. */
const NO_THREADS: PullThread[] = [];
/** No threads for any file, for the file list beside the diff of a commit or of a review range. */
const NO_THREADS_BY_FILE = new Map<string, PullThread[]>();

/**
 * Whether a file matches the file filter: every word of it is in its path or its old path, ignoring
 * case. An empty filter matches every file.
 */
export function matchesFileFilter(file: Pick<PullFile, "path" | "from">, filter: string): boolean {
  const where = `${file.path} ${file.from ?? ""}`.toLowerCase();
  return filter
    .toLowerCase()
    .split(/\s+/)
    .every((word) => where.includes(word));
}

/**
 * The file to view next, by path: the `current` one while it is closed and still to be viewed, else
 * the next one `toView` after it, starting over at the top. Null when no other is left.
 */
export function nextToView<T extends { path: string }>(
  files: T[],
  current: string | null,
  toView: (file: T) => boolean,
  isOpen: (file: T) => boolean,
): string | null {
  const at = files.findIndex((file) => file.path === current);
  const here = files[at];
  if (here && toView(here) && !isOpen(here)) return here.path;
  const others = [...files.slice(at + 1), ...files.slice(0, Math.max(at, 0))];
  return others.find(toView)?.path ?? null;
}

/** The unresolved threads of `files` as the page shows them: file by file, those above a diff before those in it. */
export function openThreadsInOrder(
  files: Pick<PullFile, "path" | "patch">[],
  threadsByFile: Map<string, PullThread[]>,
): PullThread[] {
  return files.flatMap((file) => {
    const open = (threadsByFile.get(file.path) ?? NO_THREADS).filter((thread) => !thread.isResolved && !thread.pending);
    if (open.length < 2) return open;
    const lines = parsePatch(file.patch ?? "");
    // -1 for one whose line is not in the diff, which is listed above it
    const placeOf = ({ side, line }: PullThread) =>
      line === null ? -1 : lines.findIndex((each) => line === (side === "LEFT" ? each.oldLine : each.newLine));
    return open.sort((a, b) => placeOf(a) - placeOf(b));
  });
}

/** The element id of a file's diff, for jumping to it from the list. */
function fileAnchor(path: string): string {
  return `pull-file-${encodeURIComponent(path)}`;
}

/** Where the page starts below its sticky header, which rows and files keep clear of when scrolled to. */
function topEdge(element: HTMLElement): number {
  return Number.parseFloat(getComputedStyle(element).scrollMarginTop) || 0;
}

/** The files grouped by folder, in the order given, for the list beside the diffs. */
export function filesByFolder<T extends { path: string }>(files: T[]): [string, T[]][] {
  return [...Map.groupBy(files, (file) => file.path.slice(0, Math.max(file.path.lastIndexOf("/"), 0))).entries()];
}

function StatusIcon({ status }: { status: string }) {
  const look = "size-3.5 shrink-0";
  if (status === "added") return <FilePlus className={cn(look, "text-ok")} aria-label="added" />;
  if (status === "removed") return <FileMinus className={cn(look, "text-bad")} aria-label="removed" />;
  if (status === "renamed") return <FileSymlink className={cn(look, "text-info")} aria-label="renamed" />;
  return <FilePen className={cn(look, "text-muted-foreground")} aria-label={status} />;
}

/** The changed files by folder, each a button that opens its diff and scrolls to it. */
function FileTree({
  files,
  threadsByFile,
  onJump,
}: {
  files: PullFile[];
  threadsByFile: Map<string, PullThread[]>;
  onJump: (path: string) => void;
}) {
  return (
    <nav
      aria-label="Changed files"
      className="sticky top-[calc(var(--board-header-height)+0.25rem)] max-h-[calc(100dvh-var(--board-header-height)-1.25rem)] overflow-y-auto rounded-lg border bg-card py-1 text-xs"
    >
      {filesByFolder(files).map(([folder, inFolder]) => (
        <div key={folder}>
          {folder && (
            <p className="truncate px-2 pt-1.5 font-mono text-muted-foreground" title={folder}>
              {folder}/
            </p>
          )}
          <ul>
            {inFolder.map((file) => {
              const threads = threadsByFile.get(file.path)?.length ?? 0;
              const viewed = file.viewed === "VIEWED";
              return (
                <li key={file.path}>
                  <button
                    type="button"
                    title={file.path}
                    onClick={() => onJump(file.path)}
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-1.5 py-0.5 pr-2 text-left hover:bg-muted",
                      folder ? "pl-4" : "pl-2",
                    )}
                  >
                    <StatusIcon status={file.status} />
                    <span
                      className={cn(
                        "min-w-0 flex-1 truncate font-mono",
                        viewed && "text-muted-foreground line-through",
                      )}
                    >
                      {file.path.slice(folder ? folder.length + 1 : 0)}
                    </span>
                    {threads > 0 && (
                      <span className="flex shrink-0 items-center gap-0.5 text-muted-foreground">
                        <MessageSquare className="size-3" aria-hidden /> {threads}
                      </span>
                    )}
                    <span className="shrink-0 font-mono">
                      <span className="text-ok">+{file.additions}</span>{" "}
                      <span className="text-bad">-{file.deletions}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}

/**
 * What reads a changed file on both sides, at the commits its diff is between, when unchanged lines
 * of it are expanded. None for a file that is on one side only, all of which the diff shows. What
 * cannot be read is said, with GitHub as the place to see it.
 */
function useFilesLoader(
  slug: string,
  number: number,
  head: string,
  base: string | null | undefined,
  baseRef: string,
  { path, from, status, patch }: PullFile,
) {
  return useMemo(() => {
    if (!patch || status === "added" || status === "removed" || base === null) return undefined;
    return async () => {
      try {
        const [before, after] = await Promise.all([
          readText(pullTextUrl(slug, number, head, path, from ?? null, "before", base, baseRef)),
          readText(pullTextUrl(slug, number, head, path, null, "after", base)),
        ]);
        if (before === null || after === null) throw new Error("GitHub does not have the file at this commit");
        // the wrong lines are worse than none
        if (!patchFits(patch, before, after)) throw new Error("The file read is not the one this diff was made from");
        return { oldFile: { name: from ?? path, contents: before }, newFile: { name: path, contents: after } };
      } catch (error) {
        showToast("warning", `No more lines of ${path} to show here; open it on GitHub. ${errorMessage(error)}`);
        throw error;
      }
    };
  }, [slug, number, head, base, baseRef, path, from, status, patch]);
}

/**
 * One changed file: a header with its stats, GitHub links and "Viewed" mark, over its diff and its
 * review threads. The diff is drawn only while the file is open.
 */
// memo: opening one file, or typing in the filter, does not redraw every other diff
export const FileDiff = memo(function FileDiff({
  slug,
  number,
  head,
  base,
  baseRef,
  file,
  threads,
  diffStyle,
  now,
  open,
  canMarkViewed,
  onToggle,
  onViewed,
  onReview,
  reviewId,
  canComment,
}: {
  slug: string;
  number: number;
  head: string;
  /**
   * The commit the before side is read at: undefined for the pull request's merge base, null for
   * none (the diff of a root commit).
   */
  base: string | null | undefined;
  /** The branch the pull request goes into. */
  baseRef: string;
  file: PullFile;
  threads: PullThread[];
  diffStyle: DiffStyle;
  now: number;
  open: boolean;
  /** Whether the file is in the pull request's file list, the only files GitHub takes a viewed mark for. */
  canMarkViewed: boolean;
  onToggle: (path: string, open: boolean) => void;
  onViewed: (path: string, viewed: boolean) => void;
  onReview?: (target: InlineReviewTarget) => void;
  reviewId?: string | null;
  canComment?: boolean;
}) {
  const patch = useMemo(() => filePatch(file), [file]);
  // threads whose line is not in the diff (any more) are listed above it instead of inside it
  const [inline, loose] = useMemo(() => {
    const sides = patchSides(file.patch ?? "");
    const inline = threads.filter((thread) => sides.has(`${thread.side}:${thread.line}`));
    return [inline, threads.filter((thread) => !inline.includes(thread))];
  }, [file.patch, threads]);
  const loadFiles = useFilesLoader(slug, number, head, base, baseRef, file);
  const generated = generatedKind(file.path);
  const unresolved = threads.filter((thread) => !thread.isResolved && !thread.pending).length;
  const canReviewLine = Boolean(canComment && file.reviewPatchId && !imageType(file.path));
  const reviewLine = useCallback(
    (side: PullThread["side"], line: number, changed: boolean) => {
      if (!onReview || !file.reviewPatchId) return;
      const target = { head, url: file.url };
      const row =
        changed &&
        parsePatch(file.patch ?? "").find((row) =>
          side === "RIGHT" ? row.kind === "add" && row.newLine === line : row.kind === "del" && row.oldLine === line,
        );
      onReview(
        row
          ? {
              ...target,
              action: "add",
              position: { path: file.path, patchId: file.reviewPatchId, side, line },
              reviewId: reviewId ?? null,
              text: row.text.replace(/\r$/, ""),
            }
          : { ...target, action: "unsupported" },
      );
    },
    [file, head, onReview, reviewId],
  );
  const renderThread = (thread: PullThread) => (
    <Thread
      key={thread.id}
      thread={thread}
      now={now}
      actions={onReview && <PullThreadActions thread={thread} head={head} fallback={file.url} onReview={onReview} />}
    />
  );
  return (
    <details
      id={fileAnchor(file.path)}
      open={open}
      onToggle={(event) => onToggle(file.path, event.currentTarget.open)}
      className="scroll-mt-(--board-header-height) overflow-hidden rounded-lg border bg-card"
    >
      {/* a row for j and k, which move to the next and previous file; o opens it on GitHub */}
      <summary
        data-row={file.url}
        data-item={file.path}
        data-row-align="start"
        className="flex cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5 text-sm"
      >
        <span className="min-w-0 truncate font-mono text-xs" title={file.path}>
          {file.from && <span className="text-muted-foreground">{file.from} to </span>}
          {file.path}
        </span>
        {file.status !== "modified" && <Badge variant="outline">{file.status}</Badge>}
        {generated && (
          <Badge variant="outline" className="text-muted-foreground">
            {generated}
          </Badge>
        )}
        {file.viewed === "DISMISSED" && (
          <Badge variant="outline" className="border-warn/30 bg-warn/10 text-warn">
            changed since viewed
          </Badge>
        )}
        {imageType(file.path) && <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" aria-label="picture" />}
        {unresolved > 0 && (
          <span
            className="flex shrink-0 items-center gap-0.5 text-xs text-warn"
            title={`${unresolved} unresolved ${unresolved === 1 ? "comment thread" : "comment threads"}`}
          >
            <MessageSquare className="size-3.5" aria-hidden /> {unresolved}
          </span>
        )}
        <span className="ml-auto shrink-0 font-mono text-xs">
          <span className="text-ok">+{file.additions}</span> <span className="text-bad">-{file.deletions}</span>
        </span>
        <a
          href={file.url}
          target="_blank"
          rel="noreferrer"
          className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          title="Open this diff on GitHub"
        >
          View on GitHub
        </a>
        {canMarkViewed && (
          <label
            className="flex shrink-0 cursor-pointer items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
            title="Your viewed mark on GitHub; it is taken back when the file changes"
          >
            <input
              type="checkbox"
              className="cursor-pointer accent-primary"
              checked={file.viewed === "VIEWED"}
              onChange={(event) => onViewed(file.path, event.currentTarget.checked)}
            />
            Viewed
          </label>
        )}
      </summary>
      <div className="border-t">
        {loose.length > 0 && (
          <div className="space-y-2 border-b px-3 py-2">
            <p className="text-xs text-muted-foreground">Comments outside the displayed lines</p>
            {loose.map(renderThread)}
          </div>
        )}
        {/* a closed file is not drawn at all, so a huge diff or a picture costs nothing until it is opened */}
        {open && (
          <RichDiff
            file={file.path}
            before={
              file.status === "added" || base === null
                ? null
                : pullBlobUrl(slug, number, head, file.path, file.from ?? null, "before", base, baseRef)
            }
            after={file.status === "removed" ? null : pullBlobUrl(slug, number, head, file.path, null, "after", base)}
            text={() =>
              patch ? (
                <>
                  {canComment && !canReviewLine && (
                    <p className="px-3 py-2 text-xs text-muted-foreground">
                      Open this file on GitHub to leave an inline comment.
                    </p>
                  )}
                  <Diff
                    patch={patch}
                    threads={inline}
                    diffStyle={diffStyle}
                    now={now}
                    loadFiles={loadFiles}
                    onReviewLine={canReviewLine ? reviewLine : undefined}
                    renderThread={renderThread}
                  />
                </>
              ) : (
                <p className="px-3 py-2 text-xs text-muted-foreground">
                  {file.additions + file.deletions === 0
                    ? "No text changes to show (binary file, or renamed without edits)."
                    : "This diff is too large for GitHub to send. Open it on GitHub."}
                </p>
              )
            }
          />
        )}
      </div>
    </details>
  );
});

/**
 * A small on-off button of the files toolbar. A `label` follows the icon, and is hidden on narrow
 * screens, where only a screen reader says it.
 */
function ToggleButton({
  on,
  onClick,
  title,
  label,
  disabled,
  children,
  className,
}: {
  on: boolean;
  onClick: () => void;
  title: string;
  label?: string;
  disabled?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Button
      variant="toggle"
      size="control"
      aria-pressed={on}
      aria-label={label}
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={className}
    >
      {children}
      {label && <span className="hidden sm:inline">{label}</span>}
    </Button>
  );
}

/** Hides the text of a filter of the diff, leaving its icon and tooltip, when the row lacks the room for it. */
const FILES_TEXT = "@max-[58rem]/toolbar:sr-only";

/** The "Files changed" section of a pull request page, showing the changes `scope` picks. */
export function PullFiles({
  pull,
  now,
  scope,
  onScope,
  active,
  onShow,
}: {
  pull: PullDetail;
  now: number;
  scope: DiffScope;
  onScope: (scope: DiffScope) => void;
  /** Whether this section is the one shown. */
  active: boolean;
  /** Show this section, when a shortcut goes to something in it. */
  onShow: () => void;
}) {
  const [diffStyle, setDiffStyle] = useDiffStyle();
  const wrap = useSetting(DIFF_WRAP) === "wrap";
  const hideSpace = useSetting(DIFF_WHITESPACE) === "hide";
  const tree = useSetting(PULL_FILE_TREE) === "shown" && pull.files.length > 1;
  const [fileFilter, setFileFilter] = useState("");
  // only files with unresolved review threads; review threads are shown only with all changes
  const [onlyOpen, setOnlyOpen] = useState(false);
  const [reviewTarget, setReviewTarget] = useState<InlineReviewTarget | null>(null);
  const pendingReview = pull.pendingReview;
  const canUseDraft = pull.state === "OPEN" && (!pendingReview || pendingReview.head === pull.headSha);
  const filesUrl = `${pull.url}/files`;
  // files opened by hand, or all at once, by path; every other starts closed
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const onToggle = useCallback(
    (path: string, open: boolean) => setOpened((now) => (now[path] === open ? now : { ...now, [path]: open })),
    [],
  );
  // kept between renders so a diff is only redrawn when its own threads change
  const threadsByFile = useMemo(() => Map.groupBy(pull.threads, (thread) => thread.path), [pull.threads]);
  const openPaths = useMemo(
    () => new Set(pull.threads.filter((thread) => !thread.isResolved && !thread.pending).map((thread) => thread.path)),
    [pull.threads],
  );
  const openThreads = pull.threads.filter((thread) => !thread.isResolved && !thread.pending).length;

  // marks sent to GitHub, shown over the pull request as read until a read of it agrees; kept out
  // of the query cache so a read started by another write is neither cancelled nor overwritten
  const [marks, setMarks] = useState<Record<string, PullFile["viewed"]>>({});
  const [seen, setSeen] = useState(pull.files);
  if (seen !== pull.files) {
    setSeen(pull.files);
    const server = new Map(pull.files.map((file) => [file.path, file.viewed]));
    // a mark stays until the read agrees, or no longer lists its file
    setMarks((now) =>
      Object.fromEntries(Object.entries(now).filter(([path, mark]) => server.has(path) && server.get(path) !== mark)),
    );
  }
  const files = useMemo(
    () => pull.files.map((file) => (marks[file.path] ? { ...file, viewed: marks[file.path] ?? file.viewed } : file)),
    [pull.files, marks],
  );

  // a commit no longer listed (after a force push), or a review range gone, shows all changes again
  const since = commitsSinceReview(pull);
  const commit = scope.kind === "commit" ? (pull.commits.find((each) => each.sha === scope.sha) ?? null) : null;
  const range = commit
    ? { head: commit.sha, base: null }
    : scope.kind === "since" && since
      ? { head: pull.headSha, base: pull.reviewedSha }
      : null;
  const changes = usePullChanges(pull.slug, pull.number, range?.head ?? null, range?.base ?? null);
  // the viewed marks are the pull request's, by path, whichever changes are shown
  const scoped = useMemo(() => {
    if (!changes.data) return null;
    const viewed = new Map(files.map((file) => [file.path, file.viewed]));
    return changes.data.files.map((file) => ({ ...file, viewed: viewed.get(file.path) ?? file.viewed }));
  }, [changes.data, files]);
  const listed = range ? (scoped ?? []) : files;
  // a commit can touch a file the pull request as a whole does not change, as when a later commit reverts it
  const viewable = useMemo(() => new Set(pull.files.map((file) => file.path)), [pull.files]);
  const outsideThreadsBox = useRef<HTMLDivElement>(null);

  const { mutate } = useMutation({
    mutationFn: ({ path, viewed }: { path: string; viewed: boolean }) =>
      post("/api/pull/viewed", { slug: pull.slug, number: pull.number, path, viewed }),
    onMutate: ({ path, viewed }) => setMarks((now) => ({ ...now, [path]: viewed ? "VIEWED" : "UNVIEWED" })),
    onError: (error, { path, viewed }) => {
      showToast("error", `${path} was not marked: ${errorMessage(error)}`);
      setMarks(({ [path]: _, ...rest }) => rest);
      onToggle(path, viewed);
    },
  });
  // a file marked viewed closes, as on GitHub, and opens again when the mark is taken off
  const onViewed = useCallback(
    (path: string, viewed: boolean) => {
      mutate({ path, viewed });
      onToggle(path, !viewed);
    },
    [mutate, onToggle],
  );

  // the place to return to, from when this section is shown until its changes are read
  const [resuming, setResuming] = useState<PullPlace | null>(null);
  // set while a shortcut that goes to a place of its own shows this section
  const going = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only being shown returns to the place, not what changes meanwhile
  useLayoutEffect(() => {
    const place = active && !going.current ? readPullPlace(pull.slug, pull.number, pull.headSha) : null;
    // changes picked elsewhere on the page are shown from their top, unless they were the last ones read
    const wanted = place && (scope.kind === "all" || sameScope(scope, place.scope)) ? place : null;
    setResuming(wanted);
    if (wanted && !sameScope(scope, wanted.scope)) onScope(wanted.scope);
  }, [active]);
  const showHere = () => {
    going.current = true;
    flushSync(() => {
      setResuming(null);
      onShow();
    });
    going.current = false;
  };

  const jump = (path: string) => {
    onToggle(path, true);
    // after the diff has opened, so it is scrolled to where it will be
    requestAnimationFrame(() => {
      // j and k go on from this file, also after another tab was shown
      focusRow(document.getElementById(fileAnchor(path))?.querySelector("summary") ?? undefined);
    });
  };

  const onlyOpenNow = onlyOpen && !range && openThreads > 0;
  const shown = listed.filter(
    (file) => matchesFileFilter(file, fileFilter) && (!onlyOpenNow || openPaths.has(file.path)),
  );
  const outsideFiles = pull.threads.filter(
    (thread) =>
      !viewable.has(thread.path) &&
      matchesFileFilter(thread, fileFilter) &&
      (!onlyOpenNow || (!thread.isResolved && !thread.pending)),
  );
  useShortcut("pullViewed", () => {
    // Focus on an outside thread must not act on the last file visited.
    const path = outsideThreadsBox.current?.contains(document.activeElement) ? null : currentRowItem();
    const file = shown.find((other) => other.path === path);
    if (!file) return showToast("info", "Move to a changed file first");
    if (range && !viewable.has(file.path))
      return showToast("info", "The pull request as a whole does not change this file, so it has no viewed mark");
    const viewed = file.viewed !== "VIEWED";
    onViewed(file.path, viewed);
    // once its diff has closed, so the next file is scrolled to where it will be
    if (viewed) requestAnimationFrame(() => moveRow(1));
  });
  const isOpen = (file: PullFile) => opened[file.path] ?? false;
  const toView = (file: PullFile) => file.viewed !== "VIEWED" && (!range || viewable.has(file.path));
  useShortcut("pullNextUnviewed", () => {
    showHere();
    const path = nextToView(shown, currentRowItem(), toView, isOpen);
    if (path) jump(path);
    else showToast("info", "No other file shown is left to view");
  });
  const drawTimer = useRef(0);
  useEffect(() => () => window.clearInterval(drawTimer.current), []);
  /** Open a file, make it the current row, and call `then` once `find` finds its element, or with none in the end. */
  const openAt = (
    path: string,
    find: (box: HTMLElement) => HTMLElement | undefined,
    then: (drawn: HTMLElement | undefined, summary: HTMLElement) => void,
  ) => {
    const box = document.getElementById(fileAnchor(path));
    const summary = box?.querySelector("summary");
    if (!box || !summary) return;
    onToggle(path, true);
    // the file is the current row, so j, k and v go on from it
    focusRow(summary);
    const top = window.scrollY;
    window.clearInterval(drawTimer.current);
    let tries = 0;
    // the viewer draws the diff, and the threads in it, a moment after the file opens
    drawTimer.current = window.setInterval(() => {
      const moved = document.activeElement !== summary || window.scrollY !== top;
      const drawn = moved ? undefined : find(box);
      if (!moved && !drawn && ++tries < 100) return;
      window.clearInterval(drawTimer.current);
      if (!moved) then(drawn, summary);
    }, 50);
  };
  // the thread gone to last, which the next one follows while its file is still the current one
  const lastThread = useRef<PullThread | null>(null);
  const jumpToThread = (thread: PullThread) => {
    lastThread.current = thread;
    if (!viewable.has(thread.path)) {
      const target = [...(outsideThreadsBox.current?.querySelectorAll<HTMLElement>("[data-thread]") ?? [])].find(
        (element) => element.dataset.thread === thread.id,
      );
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "start" });
      return;
    }
    openAt(
      thread.path,
      (box) =>
        [...box.querySelectorAll<HTMLElement>("[data-thread]")].find(
          (each) => each.dataset.thread === thread.id && each.getClientRects().length > 0,
        ),
      (drawn) => {
        if (drawn) {
          drawn.focus({ preventScroll: true });
          drawn.scrollIntoView({ block: "start" });
        } else showToast("info", "The thread is on a line of the text diff; switch this file to Text to see it");
      },
    );
  };
  useShortcut("pullNextThread", () => {
    showHere();
    if (range) return showToast("info", "Review comments show only with all changes");
    const threads = [
      ...openThreadsInOrder(shown, threadsByFile),
      ...outsideFiles.filter((thread) => !thread.isResolved && !thread.pending),
    ];
    if (threads.length === 0)
      return showToast(
        "info",
        openThreads > 0 ? "No file shown has an unresolved comment thread" : "There are no unresolved comment threads",
      );
    const current = currentRowItem();
    const last = lastThread.current;
    const focusedThread = document.activeElement?.closest<HTMLElement>("[data-thread]")?.dataset.thread;
    const passed =
      last && (last.path === current || last.id === focusedThread)
        ? threads.findIndex((thread) => thread.id === last.id)
        : -1;
    // the first one in the current file or a later one, unless one of its threads was gone to
    const at = Math.max(
      shown.findIndex((file) => file.path === current),
      0,
    );
    const from = new Set(shown.slice(at).map((file) => file.path));
    const next =
      passed >= 0 ? threads[passed + 1] : threads.find((thread) => from.has(thread.path) || !viewable.has(thread.path));
    const target = next ?? threads[0];
    if (target) jumpToThread(target);
  });

  // said once per visit; going back and forth between the tabs needs no explaining
  const saidResumed = useRef(false);
  const resume = ({ path, open, viewed, line }: PullPlace) => {
    const file = shown.find((other) => other.path === path);
    if (!file) return;
    // done with since, or closed as done: on to the next one, as v and then the key for it would
    const done = file.viewed === "VIEWED" && !(open && viewed);
    const next = done ? nextToView(shown, path, toView, isOpen) : null;
    if (next) jump(next);
    else if (open && !done && line)
      openAt(
        path,
        (box) => rowOfLine(box, line),
        (row, summary) => {
          if (!row) return;
          window.scrollBy(0, row.getBoundingClientRect().top - topEdge(summary));
          // out of view now, where Space would close the file instead of scrolling; it stays the current row
          summary.blur();
        },
      );
    else if (open && !done) jump(path);
    else focusRow(document.getElementById(fileAnchor(path))?.querySelector("summary") ?? undefined);
    if (!saidResumed.current) showToast("info", `Back to where you left off: ${next ?? path}`);
    saidResumed.current = true;
  };
  const changesRead = !range || scoped !== null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `resume` is of the render in which the changes are there
  useEffect(() => {
    if (!resuming) return;
    // other changes were picked while these were read
    if (!sameScope(scope, resuming.scope)) return setResuming(null);
    if (!changesRead) return;
    // after the page has scrolled to the tab
    const frame = requestAnimationFrame(() => {
      setResuming(null);
      resume(resuming);
    });
    return () => cancelAnimationFrame(frame);
  }, [resuming, scope, changesRead]);

  const savePlace = () => {
    const boxes = shown.flatMap((file) => {
      const box = document.getElementById(fileAnchor(file.path));
      return box ? [{ file, box, rect: box.getBoundingClientRect() }] : [];
    });
    const first = boxes[0];
    if (!first) return;
    const edge = topEdge(first.box) + 2; // a line cut to a sliver by the header counts as passed
    const current = currentRowItem();
    // the file moved to while it is in view, else the one at the top; none while the list is still below the top
    const at =
      boxes.find(({ file, rect }) => file.path === current && rect.bottom > edge && rect.top < window.innerHeight) ??
      (first.rect.top <= edge ? boxes.find(({ rect }) => rect.bottom > edge) : undefined);
    savePullPlace(
      pull.slug,
      pull.number,
      at
        ? {
            head: pull.headSha,
            scope,
            path: at.file.path,
            open: isOpen(at.file),
            viewed: at.file.viewed === "VIEWED",
            line: isOpen(at.file) && at.rect.top < edge - 4 ? lineAt(at.box, edge) : null,
          }
        : null,
    );
  };
  const latestSave = useRef(savePlace);
  latestSave.current = savePlace;
  // biome-ignore lint/correctness/useExhaustiveDependencies: opening a file or picking other changes moves the place too
  useEffect(() => {
    if (!active || resuming) return;
    let timer = 0;
    const later = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => latestSave.current(), 200);
    };
    later();
    window.addEventListener("scroll", later, { passive: true });
    window.addEventListener("focusin", later);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("scroll", later);
      window.removeEventListener("focusin", later);
    };
  }, [active, resuming, opened, scope]);

  // with any shown file open the button closes them all; otherwise it opens them all
  const anyOpen = shown.some(isOpen);
  const setAll = (open: boolean) =>
    setOpened((now) => ({ ...now, ...Object.fromEntries(shown.map((file) => [file.path, open])) }));
  const shortcuts = useConfig()?.shortcuts;
  const threadKey = shortcuts?.pullNextThread[0];
  const viewedCount = files.filter((file) => file.viewed === "VIEWED").length;

  return (
    <Section
      title={
        <>
          Files changed <span className="text-muted-foreground">{pull.changedFiles}</span>{" "}
          <span className="font-mono normal-case tracking-normal">
            <span className="text-ok">+{pull.additions}</span> <span className="text-bad">-{pull.deletions}</span>
          </span>
        </>
      }
      aside={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <ToggleButton
            on={wrap}
            label="Wrap"
            title="Wrap long lines instead of scrolling sideways"
            onClick={() => setSetting(DIFF_WRAP, wrap ? "scroll" : "wrap")}
          >
            <WrapText />
          </ToggleButton>
          <ToggleButton
            on={hideSpace}
            label="Hide whitespace"
            title="Show lines whose only change is whitespace as unchanged"
            onClick={() => setSetting(DIFF_WHITESPACE, hideSpace ? "show" : "hide")}
          >
            <Space />
          </ToggleButton>
          {shown.length > 0 && (
            <Button
              variant="outline"
              size="icon"
              className="pointer-coarse:size-11"
              title={anyOpen ? "Collapse all files" : "Expand all files"}
              aria-label={anyOpen ? "Collapse all" : "Expand all"}
              onClick={() => setAll(!anyOpen)}
            >
              {anyOpen ? <ChevronsDownUp /> : <ChevronsUpDown />}
            </Button>
          )}
          <Segmented label="Diff layout" value={diffStyle} options={DIFF_STYLE_OPTIONS} onChange={setDiffStyle} />
        </div>
      }
    >
      <div className="@container/toolbar">
        <div className="flex flex-wrap items-center gap-2">
          {pull.files.length > 1 && (
            <>
              <ToggleButton
                on={tree}
                title={tree ? "Hide the list of files" : "Show the list of files"}
                onClick={() => setSetting(PULL_FILE_TREE, tree ? "hidden" : "shown")}
                className="hidden lg:inline-flex"
              >
                <PanelLeft /> Files
              </ToggleButton>
              <FilterBox
                value={fileFilter}
                onChange={setFileFilter}
                label="Filter files"
                className="sm:w-auto sm:max-w-64 sm:min-w-44 sm:flex-1"
              />
            </>
          )}
          {openThreads > 0 && !range && (
            <ToggleButton
              on={onlyOpenNow}
              title={`${onlyOpenNow ? "Show every file" : "Show only the files with unresolved comments"}${threadKey ? `. ${formatCombo(threadKey)} goes to the next unresolved thread` : ""}`}
              onClick={() => setOnlyOpen(!onlyOpenNow)}
            >
              <MessageSquare /> {openThreads} <span className={FILES_TEXT}>unresolved</span>
            </ToggleButton>
          )}
          {(fileFilter.trim() || onlyOpenNow) && (
            <span className="text-xs text-muted-foreground">
              {shown.length} of {listed.length} files
            </span>
          )}
          {pull.reviewedSha && pull.reviewedSha !== pull.headSha && (
            <ToggleButton
              on={scope.kind === "since" && since !== null}
              disabled={!since}
              title={
                since
                  ? "Show only what changed since your last review"
                  : pull.commitCount > pull.commits.length
                    ? `Your last review was of a commit that is not among the ${pull.commits.length} newest, or that the branch no longer has`
                    : "Your last review was of a commit no longer on this branch; it was rewritten since"
              }
              onClick={() => onScope(scope.kind === "since" ? { kind: "all" } : { kind: "since" })}
            >
              <GitCompareArrows /> <span className={FILES_TEXT}>Since your review</span>
              {since && (
                <span className="text-muted-foreground">
                  ({since.length} {since.length === 1 ? "commit" : "commits"})
                </span>
              )}
            </ToggleButton>
          )}
          <span className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
            {viewedCount} of {pull.files.length} viewed
            <ShortcutKey combo={shortcuts?.pullViewed[0]} does="mark the file moved to as viewed and go to the next" />
            <ShortcutKey combo={shortcuts?.pullNextUnviewed[0]} does="open the next file not viewed yet" />
          </span>
        </div>
      </div>
      {pendingReview && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-sm"
        >
          <span className="flex-1">
            Pending review on GitHub ({pendingReview.commentCount}{" "}
            {pendingReview.commentCount === 1 ? "comment" : "comments"})
            {pendingReview.head !== pull.headSha && ". The draft is on a different commit."}
          </span>
          {canUseDraft ? (
            <Button
              size="xs"
              onClick={() =>
                setReviewTarget({ action: "submit", review: pendingReview, head: pull.headSha, url: filesUrl })
              }
            >
              Submit pending review
            </Button>
          ) : (
            <a href={filesUrl} target="_blank" rel="noreferrer" className="underline">
              Open on GitHub
            </a>
          )}
        </div>
      )}
      {!range && canUseDraft && pull.files.length > 0 && (
        <p className="text-xs text-muted-foreground">
          {hideSpace
            ? "Show whitespace changes to leave inline comments."
            : "Select a changed line number to add a pending comment."}
        </p>
      )}
      {range && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-sm">
          <GitCommitHorizontal className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1">
            {commit ? (
              <>
                Changes in commit <span className="font-mono">{commit.sha.slice(0, 7)}</span>: {commit.subject}
              </>
            ) : (
              <>
                Changes since your last review at <span className="font-mono">{pull.reviewedSha?.slice(0, 7)}</span>
              </>
            )}
            <span className="text-muted-foreground">. Open all changes for inline review.</span>
          </span>
          <Button variant="outline" size="xs" onClick={() => onScope({ kind: "all" })}>
            Show all changes
          </Button>
        </div>
      )}
      {range && changes.isLoading && <p className="text-sm text-muted-foreground">Loading the changes</p>}
      {range && changes.error && <ErrorText error={changes.error} className="text-sm" />}
      <div className={cn("grid gap-3", tree && "lg:grid-cols-[min(var(--file-list-width),25%)_minmax(0,1fr)]")}>
        {tree && (
          <div className="hidden lg:block">
            <FileTree files={shown} threadsByFile={range ? NO_THREADS_BY_FILE : threadsByFile} onJump={jump} />
          </div>
        )}
        <div className="min-w-0 space-y-2">
          {shown.map((file) => (
            <FileDiff
              key={file.path}
              slug={pull.slug}
              number={pull.number}
              head={range?.head ?? pull.headSha}
              base={range ? (changes.data?.base ?? null) : undefined}
              baseRef={pull.baseRef}
              file={file}
              // review comments sit on lines of the whole diff, so they are left out of the others
              threads={range ? NO_THREADS : (threadsByFile.get(file.path) ?? NO_THREADS)}
              diffStyle={diffStyle}
              now={now}
              open={isOpen(file)}
              canMarkViewed={!range || viewable.has(file.path)}
              onToggle={onToggle}
              onViewed={onViewed}
              onReview={range ? undefined : setReviewTarget}
              reviewId={pendingReview?.id ?? null}
              canComment={!range && canUseDraft && !hideSpace}
            />
          ))}
          {shown.length === 0 && listed.length > 0 && (
            <p className="text-sm text-muted-foreground">No files match the filter.</p>
          )}
          {range && scoped?.length === 0 && <p className="text-sm text-muted-foreground">No files changed.</p>}
          {range && changes.data?.truncated && (
            <p className="text-sm text-muted-foreground">
              GitHub sends at most {changes.data.files.length} files here, so there may be more.{" "}
              <a
                href={commit ? commit.url : `${pull.url}/files/${range.base}..${range.head}`}
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                See all on GitHub
              </a>
            </p>
          )}
          {!range && pull.changedFiles > pull.files.length && (
            <p className="text-sm text-muted-foreground">
              Showing the first {pull.files.length} of {pull.changedFiles} files.{" "}
              <a href={`${pull.url}/files`} target="_blank" rel="noreferrer" className="underline">
                See all on GitHub
              </a>
            </p>
          )}
          {!range && outsideFiles.length > 0 && (
            <div ref={outsideThreadsBox} className="space-y-2 rounded-lg border p-3">
              <p className="text-xs text-muted-foreground">Review threads on files outside this diff</p>
              {outsideFiles.map((thread) => (
                <div key={thread.id} className="space-y-1">
                  <p className="font-mono text-xs">{thread.path}</p>
                  <Thread
                    thread={thread}
                    now={now}
                    actions={
                      <PullThreadActions
                        thread={thread}
                        head={pull.headSha}
                        fallback={filesUrl}
                        onReview={setReviewTarget}
                      />
                    }
                  />
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      {reviewTarget && <PullInlineReview pull={pull} target={reviewTarget} onClose={() => setReviewTarget(null)} />}
    </Section>
  );
}

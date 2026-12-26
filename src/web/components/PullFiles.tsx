/**
 * The files a pull request changed: a list to jump through, a filter, and each file's diff with its
 * review threads and GitHub's "Viewed" mark. Writing a line comment is left to GitHub (ADR 0010).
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
  MessageSquarePlus,
  PanelLeft,
  Space,
  WrapText,
} from "lucide-react";
import { memo, type ReactNode, useCallback, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { cn } from "@/lib/utils";
import { filePatch, patchSides } from "../../shared/diff.ts";
import { generatedKind, imageType } from "../../shared/files.ts";
import type { PullCommit, PullDetail, PullFile, PullThread } from "../../shared/types.ts";
import { post, pullBlobUrl, useConfig, usePullChanges } from "../api.ts";
import { currentRowItem, moveRow } from "../rowNav.ts";
import { useShortcut } from "../shortcuts.ts";
import { DIFF_WHITESPACE, DIFF_WRAP, PULL_FILE_TREE, setSetting, useSetting } from "../theme.ts";
import { errorMessage, showToast } from "../toast.ts";
import { DIFF_STYLE_OPTIONS, Diff, type DiffStyle, Thread, useDiffStyle } from "./Diff.tsx";
import { FilterBox } from "./FilterBox.tsx";
import { ErrorText } from "./form.tsx";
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

/** The element id of a file's diff, for jumping to it from the list. */
function fileAnchor(path: string): string {
  return `pull-file-${encodeURIComponent(path)}`;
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
 * One changed file: a header with its stats, GitHub links and "Viewed" mark, over its diff and its
 * review threads. The diff is drawn only while the file is open.
 */
// memo: opening one file, or typing in the filter, does not redraw every other diff
export const FileDiff = memo(function FileDiff({
  slug,
  number,
  head,
  base,
  file,
  threads,
  diffStyle,
  now,
  open,
  canMarkViewed,
  onToggle,
  onViewed,
}: {
  slug: string;
  number: number;
  head: string;
  /**
   * The commit the before side is read at: undefined for the pull request's merge base, null for
   * none (the diff of a root commit).
   */
  base: string | null | undefined;
  file: PullFile;
  threads: PullThread[];
  diffStyle: DiffStyle;
  now: number;
  open: boolean;
  /** Whether the file is in the pull request's file list, the only files GitHub takes a viewed mark for. */
  canMarkViewed: boolean;
  onToggle: (path: string, open: boolean) => void;
  onViewed: (path: string, viewed: boolean) => void;
}) {
  const patch = useMemo(() => filePatch(file), [file]);
  // threads whose line is not in the diff (any more) are listed above it instead of inside it
  const [inline, loose] = useMemo(() => {
    const sides = patchSides(file.patch ?? "");
    const inline = threads.filter((thread) => sides.has(`${thread.side}:${thread.line}`));
    return [inline, threads.filter((thread) => !inline.includes(thread))];
  }, [file.patch, threads]);
  const generated = generatedKind(file.path);
  const unresolved = threads.filter((thread) => !thread.isResolved).length;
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
          title="Line comments are written on GitHub"
        >
          <MessageSquarePlus className="size-3.5" /> Comment on GitHub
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
            <p className="text-xs text-muted-foreground">Comments on earlier versions of this file</p>
            {loose.map((thread) => (
              <Thread key={thread.comments[0]?.url} thread={thread} now={now} />
            ))}
          </div>
        )}
        {/* a closed file is not drawn at all, so a huge diff or a picture costs nothing until it is opened */}
        {open && (
          <RichDiff
            file={file.path}
            before={
              file.status === "added" || base === null
                ? null
                : pullBlobUrl(slug, number, head, file.path, file.from ?? null, "before", base)
            }
            after={file.status === "removed" ? null : pullBlobUrl(slug, number, head, file.path, null, "after", base)}
            text={() =>
              patch ? (
                <Diff patch={patch} threads={inline} diffStyle={diffStyle} now={now} />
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

/** The "Files changed" section of a pull request page, showing the changes `scope` picks. */
export function PullFiles({
  pull,
  now,
  scope,
  onScope,
}: {
  pull: PullDetail;
  now: number;
  scope: DiffScope;
  onScope: (scope: DiffScope) => void;
}) {
  const [diffStyle, setDiffStyle] = useDiffStyle();
  const wrap = useSetting(DIFF_WRAP) === "wrap";
  const hideSpace = useSetting(DIFF_WHITESPACE) === "hide";
  const tree = useSetting(PULL_FILE_TREE) === "shown" && pull.files.length > 1;
  const [fileFilter, setFileFilter] = useState("");
  // only files with unresolved review threads; review threads are shown only with all changes
  const [onlyOpen, setOnlyOpen] = useState(false);
  // files opened by hand, or all at once, by path; every other starts closed
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const onToggle = useCallback(
    (path: string, open: boolean) => setOpened((now) => (now[path] === open ? now : { ...now, [path]: open })),
    [],
  );
  // kept between renders so a diff is only redrawn when its own threads change
  const threadsByFile = useMemo(() => Map.groupBy(pull.threads, (thread) => thread.path), [pull.threads]);
  const openPaths = useMemo(
    () => new Set(pull.threads.filter((thread) => !thread.isResolved).map((thread) => thread.path)),
    [pull.threads],
  );
  const openThreads = pull.threads.filter((thread) => !thread.isResolved).length;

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

  const jump = (path: string) => {
    onToggle(path, true);
    // after the diff has opened, so it is scrolled to where it will be
    requestAnimationFrame(() => {
      const target = document.getElementById(fileAnchor(path));
      target?.scrollIntoView({ block: "start" });
      // j and k go on from this file
      target?.querySelector("summary")?.focus({ preventScroll: true });
    });
  };

  const onlyOpenNow = onlyOpen && !range && openThreads > 0;
  const shown = listed.filter(
    (file) => matchesFileFilter(file, fileFilter) && (!onlyOpenNow || openPaths.has(file.path)),
  );
  useShortcut("pullViewed", () => {
    // the current row is one of these only while this tab is shown
    const path = currentRowItem();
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
  // with any shown file open the button closes them all; otherwise it opens them all
  const anyOpen = shown.some(isOpen);
  const setAll = (open: boolean) =>
    setOpened((now) => ({ ...now, ...Object.fromEntries(shown.map((file) => [file.path, open])) }));
  const viewedKey = useConfig()?.shortcuts?.pullViewed[0];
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
            <FilterBox value={fileFilter} onChange={setFileFilter} label="Filter files" />
          </>
        )}
        {openThreads > 0 && !range && (
          <ToggleButton
            on={onlyOpenNow}
            title={onlyOpenNow ? "Show every file" : "Show only the files with unresolved comments"}
            onClick={() => setOnlyOpen(!onlyOpenNow)}
          >
            <MessageSquare /> {openThreads} unresolved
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
            <GitCompareArrows /> Since your review
            {since && (
              <span className="text-muted-foreground">
                ({since.length} {since.length === 1 ? "commit" : "commits"})
              </span>
            )}
          </ToggleButton>
        )}
        <span className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
          {viewedCount} of {pull.files.length} viewed
          <ShortcutKey combo={viewedKey} does="mark the file moved to as viewed and go to the next" />
        </span>
      </div>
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
            <span className="text-muted-foreground">. Review comments show with all changes.</span>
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
              file={file}
              // review comments sit on lines of the whole diff, so they are left out of the others
              threads={range ? NO_THREADS : (threadsByFile.get(file.path) ?? NO_THREADS)}
              diffStyle={diffStyle}
              now={now}
              open={isOpen(file)}
              canMarkViewed={!range || viewable.has(file.path)}
              onToggle={onToggle}
              onViewed={onViewed}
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
        </div>
      </div>
    </Section>
  );
}

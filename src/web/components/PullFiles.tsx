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
import type { PullDetail, PullFile, PullThread } from "../../shared/types.ts";
import { post, pullBlobUrl } from "../api.ts";
import { DIFF_WHITESPACE, DIFF_WRAP, PULL_FILE_TREE, setSetting, useSetting } from "../theme.ts";
import { errorMessage, showToast } from "../toast.ts";
import { DIFF_STYLE_OPTIONS, Diff, type DiffStyle, Thread, useDiffStyle } from "./Diff.tsx";
import { FilterBox } from "./FilterBox.tsx";
import { RichDiff } from "./RichDiff.tsx";
import { Section } from "./Section.tsx";

/** Diffs longer than this start collapsed, so a huge file does not bury the rest. */
const LARGE_FILE_LINES = 400;
/** One shared empty list, so a file without threads gets the same array on every render. */
const NO_THREADS: PullThread[] = [];

/**
 * Whether a file's diff starts open: one marked viewed, a lock file or generated file, and a large
 * one start closed.
 */
export function opensAtFirst(file: Pick<PullFile, "path" | "additions" | "deletions" | "viewed">): boolean {
  return (
    file.viewed !== "VIEWED" && generatedKind(file.path) === null && file.additions + file.deletions <= LARGE_FILE_LINES
  );
}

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
      className="sticky top-16 max-h-[calc(100dvh-5rem)] overflow-y-auto rounded-lg border bg-card py-1 text-xs"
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

// memo: opening one file, or typing in the filter, does not redraw every other diff
const FileDiff = memo(function FileDiff({
  slug,
  number,
  head,
  file,
  threads,
  diffStyle,
  now,
  open,
  onToggle,
  onViewed,
}: {
  slug: string;
  number: number;
  head: string;
  file: PullFile;
  threads: PullThread[];
  diffStyle: DiffStyle;
  now: number;
  open: boolean;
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
  return (
    <details
      id={fileAnchor(file.path)}
      open={open}
      onToggle={(event) => onToggle(file.path, event.currentTarget.open)}
      className="scroll-mt-16 overflow-hidden rounded-lg border bg-card"
    >
      {/* a row for j and k, which move to the next and previous file; o opens it on GitHub */}
      <summary
        data-row={file.url}
        data-row-align="start"
        className="flex scroll-mt-16 cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5 text-sm"
      >
        <span className="min-w-0 truncate font-mono text-xs" title={file.path}>
          {file.from && <span className="text-muted-foreground">{file.from} to </span>}
          {file.path}
        </span>
        {file.status !== "modified" && <Badge variant="outline">{file.status}</Badge>}
        {generated && (
          <Badge variant="outline" className="text-muted-foreground" title="Starts collapsed">
            {generated}
          </Badge>
        )}
        {file.viewed === "DISMISSED" && (
          <Badge variant="outline" className="border-warn/30 bg-warn/10 text-warn">
            changed since viewed
          </Badge>
        )}
        {imageType(file.path) && <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" aria-label="picture" />}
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
              file.status === "added" ? null : pullBlobUrl(slug, number, head, file.path, file.from ?? null, "before")
            }
            after={file.status === "removed" ? null : pullBlobUrl(slug, number, head, file.path, null, "after")}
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

/** A small on-off button of the files toolbar, for a setting kept in this browser. */
function ToggleButton({
  on,
  onClick,
  title,
  children,
  className,
}: {
  on: boolean;
  onClick: () => void;
  title: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Button
      variant={on ? "secondary" : "outline"}
      size="xs"
      aria-pressed={on}
      title={title}
      onClick={onClick}
      className={className}
    >
      {children}
    </Button>
  );
}

/** The "Files changed" section of a pull request page. */
export function PullFiles({ pull, now }: { pull: PullDetail; now: number }) {
  const [diffStyle, setDiffStyle] = useDiffStyle();
  const wrap = useSetting(DIFF_WRAP) === "wrap";
  const hideSpace = useSetting(DIFF_WHITESPACE) === "hide";
  const tree = useSetting(PULL_FILE_TREE) === "shown" && pull.files.length > 1;
  const [fileFilter, setFileFilter] = useState("");
  // files opened or closed by hand, or all at once, by path; any other is as it starts (opensAtFirst)
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const onToggle = useCallback(
    (path: string, open: boolean) => setOpened((now) => (now[path] === open ? now : { ...now, [path]: open })),
    [],
  );
  // kept between renders so a diff is only redrawn when its own threads change
  const threadsByFile = useMemo(() => Map.groupBy(pull.threads, (thread) => thread.path), [pull.threads]);

  // marks sent to GitHub, shown over the pull request as read until a read of it agrees; kept out
  // of the query cache so a read started by another write is neither cancelled nor overwritten
  const [marks, setMarks] = useState<Record<string, PullFile["viewed"]>>({});
  const [seen, setSeen] = useState({ files: pull.files, headSha: pull.headSha });
  if (seen.files !== pull.files) {
    setSeen({ files: pull.files, headSha: pull.headSha });
    const server = new Map(pull.files.map((file) => [file.path, file.viewed]));
    setMarks((now) => Object.fromEntries(Object.entries(now).filter(([path, mark]) => server.get(path) !== mark)));
    // after a push, a file whose mark GitHub took back opens again, even if it was closed by hand
    if (seen.headSha !== pull.headSha) {
      setOpened((now) => Object.fromEntries(Object.entries(now).filter(([path]) => server.get(path) !== "DISMISSED")));
    }
  }
  const files = useMemo(
    () => pull.files.map((file) => (marks[file.path] ? { ...file, viewed: marks[file.path] ?? file.viewed } : file)),
    [pull.files, marks],
  );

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

  const shown = files.filter((file) => matchesFileFilter(file, fileFilter));
  const isOpen = (file: PullFile) => opened[file.path] ?? opensAtFirst(file);
  // with any shown file open the button closes them all; otherwise it opens them all
  const anyOpen = shown.some(isOpen);
  const setAll = (open: boolean) =>
    setOpened((now) => ({ ...now, ...Object.fromEntries(shown.map((file) => [file.path, open])) }));
  const viewedCount = files.filter((file) => file.viewed === "VIEWED").length;

  return (
    <Section
      title={
        <>
          Files changed <span className="text-muted-foreground/60">{pull.changedFiles}</span>{" "}
          <span className="font-mono normal-case tracking-normal">
            <span className="text-ok">+{pull.additions}</span> <span className="text-bad">-{pull.deletions}</span>
          </span>
        </>
      }
      aside={
        <div className="flex items-center gap-2">
          {shown.length > 0 && (
            <Button variant="outline" size="xs" onClick={() => setAll(!anyOpen)}>
              {anyOpen ? <ChevronsDownUp /> : <ChevronsUpDown />}
              {anyOpen ? "Collapse all" : "Expand all"}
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
            {fileFilter.trim() && (
              <span className="text-xs text-muted-foreground">
                {shown.length} of {pull.files.length} files
              </span>
            )}
          </>
        )}
        <span className="ml-auto text-xs text-muted-foreground tabular-nums">
          {viewedCount} of {pull.files.length} viewed
        </span>
        <ToggleButton
          on={wrap}
          title="Wrap long lines instead of scrolling sideways"
          onClick={() => setSetting(DIFF_WRAP, wrap ? "scroll" : "wrap")}
        >
          <WrapText /> Wrap
        </ToggleButton>
        <ToggleButton
          on={hideSpace}
          title="Show lines whose only change is whitespace as unchanged"
          onClick={() => setSetting(DIFF_WHITESPACE, hideSpace ? "show" : "hide")}
        >
          <Space /> Hide whitespace
        </ToggleButton>
      </div>
      <div className={cn("grid gap-3", tree && "lg:grid-cols-[min(var(--file-list-width),25%)_minmax(0,1fr)]")}>
        {tree && (
          <div className="hidden lg:block">
            <FileTree files={shown} threadsByFile={threadsByFile} onJump={jump} />
          </div>
        )}
        <div className="min-w-0 space-y-2">
          {shown.map((file) => (
            <FileDiff
              key={file.path}
              slug={pull.slug}
              number={pull.number}
              head={pull.headSha}
              file={file}
              threads={threadsByFile.get(file.path) ?? NO_THREADS}
              diffStyle={diffStyle}
              now={now}
              open={isOpen(file)}
              onToggle={onToggle}
              onViewed={onViewed}
            />
          ))}
          {shown.length === 0 && pull.files.length > 0 && (
            <p className="text-sm text-muted-foreground">No files match the filter.</p>
          )}
          {pull.changedFiles > pull.files.length && (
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

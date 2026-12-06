/**
 * The commits tab of the repo page: the newest commits of one worktree's branch, read from the
 * local clone. A commit opens in place with its whole message, author and committer, parents, and
 * the files it changed with the diff of the file in focus.
 */

import { Check, ChevronRight, Copy, ExternalLink } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { type CommitSummary, type LocalRepo, MAX_COMMITS } from "../../shared/types.ts";
import { ago, useCommit, useCommitDiff, useCommits } from "../api.ts";
import type { DiffStyle } from "./Diff.tsx";
import { ErrorText, SELECT } from "./form.tsx";
import { DIFF_STYLES, KIND, PatchView } from "./WorktreeChanges.tsx";

/** Commits added by each "show more". */
const PAGE = 50;

/** "+12 -3", or "binary" when git counts no lines. */
function lineCounts(additions: number | null, deletions: number | null) {
  if (additions === null || deletions === null) return <span className="text-muted-foreground">binary</span>;
  return (
    <>
      <span className="text-emerald-500">+{additions}</span> <span className="text-red-500">-{deletions}</span>
    </>
  );
}

/** A full sha that copies itself when clicked. */
function CopySha({ sha }: { sha: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      title="Copy the full sha"
      className="inline-flex items-center gap-1 font-mono hover:text-foreground"
      onClick={() =>
        navigator.clipboard?.writeText(sha).then(
          () => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          },
          () => undefined,
        )
      }
    >
      {sha}
      {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
    </button>
  );
}

function CommitFileDiff({
  path,
  sha,
  file,
  diffStyle,
}: {
  path: string;
  sha: string;
  file: string;
  diffStyle: DiffStyle;
}) {
  const diff = useCommitDiff(path, sha, file);
  if (diff.isLoading) return <p className="p-3 text-sm text-muted-foreground">Reading diff</p>;
  if (diff.error) return <ErrorText error={diff.error} className="p-3" />;
  return <PatchView patch={diff.data?.patch ?? ""} name={file} diffStyle={diffStyle} />;
}

/** One commit opened in the list. */
function CommitView({
  path,
  summary,
  slug,
  now,
}: {
  /** The worktree whose repo holds the commit. */
  path: string;
  summary: CommitSummary;
  /** "owner/name" on GitHub, for a link to a commit that is pushed. */
  slug: string | null;
  now: number;
}) {
  const commit = useCommit(path, summary.sha);
  const [focused, setFocused] = useState<string | null>(null);
  const [diffStyle, setDiffStyle] = useState<DiffStyle>("unified");

  if (commit.isLoading) return <p className="px-3 pb-3 text-sm text-muted-foreground">Reading commit</p>;
  if (commit.error || !commit.data) return <ErrorText error={commit.error} className="px-3 pb-3" />;
  const detail = commit.data;
  const open = detail.files.find((file) => file.path === focused) ?? detail.files[0] ?? null;
  const additions = detail.files.reduce((sum, file) => sum + (file.additions ?? 0), 0);
  const deletions = detail.files.reduce((sum, file) => sum + (file.deletions ?? 0), 0);
  const committedBySomeoneElse = detail.committer !== detail.author || detail.committerEmail !== detail.authorEmail;

  return (
    <div className="space-y-3 px-3 pb-3">
      {detail.body && <p className="text-sm whitespace-pre-wrap break-words text-foreground/90">{detail.body}</p>}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
        <dt>Author</dt>
        <dd className="truncate">
          {detail.author} &lt;{detail.authorEmail}&gt;, {new Date(detail.date).toLocaleString()} (
          {ago(detail.date, now)} ago)
        </dd>
        {committedBySomeoneElse && (
          <>
            <dt>Committer</dt>
            <dd className="truncate">
              {detail.committer} &lt;{detail.committerEmail}&gt;, {new Date(detail.committedAt).toLocaleString()}
            </dd>
          </>
        )}
        <dt>Commit</dt>
        <dd className="truncate">
          <CopySha sha={detail.sha} />
        </dd>
        <dt>{detail.parents.length === 1 ? "Parent" : "Parents"}</dt>
        <dd className="truncate font-mono">
          {detail.parents.length === 0 ? "none (first commit)" : detail.parents.map((p) => p.slice(0, 7)).join(", ")}
        </dd>
      </dl>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span>
          {detail.files.length} file{detail.files.length === 1 ? "" : "s"} changed, {lineCounts(additions, deletions)}
        </span>
        {detail.parents.length > 1 && (
          <span className="text-muted-foreground">(a merge, compared with its first parent)</span>
        )}
        {slug && !summary.unpushed && (
          <Button asChild variant="outline" size="xs" className="ml-auto">
            <a href={`https://github.com/${slug}/commit/${detail.sha}`} target="_blank" rel="noreferrer">
              <ExternalLink /> GitHub
            </a>
          </Button>
        )}
      </div>
      {detail.files.length > 0 && (
        <div className="grid overflow-hidden rounded-lg border bg-card md:grid-cols-[min(var(--file-list-width),50%)_minmax(0,1fr)]">
          <ul className="max-h-[40rem] min-w-0 overflow-y-auto border-b py-1 md:border-r md:border-b-0">
            {detail.files.map((file) => (
              <li key={file.path}>
                <button
                  type="button"
                  onClick={() => setFocused(file.path)}
                  title={file.from ? `${file.from} to ${file.path}` : file.path}
                  className={cn(
                    "flex w-full min-w-0 items-center gap-2 px-2 py-1 text-left outline-none hover:bg-muted/50 focus-visible:underline",
                    open?.path === file.path && "bg-muted",
                  )}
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
                  <span className="shrink-0 font-mono text-xs tabular-nums">
                    {lineCounts(file.additions, file.deletions)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <div className="max-h-[40rem] min-w-0 overflow-auto">
            {open && (
              <>
                <div className="sticky top-0 z-10 flex items-center gap-2 border-b bg-card px-3 py-1">
                  <p className="min-w-0 flex-1 truncate font-mono text-xs" title={open.path}>
                    {open.from && <span className="text-muted-foreground">{open.from} to </span>}
                    {open.path}
                  </p>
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
                <CommitFileDiff key={open.path} path={path} sha={detail.sha} file={open.path} diffStyle={diffStyle} />
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function RepoCommits({ repo, now }: { repo: LocalRepo; now: number }) {
  const [worktreePath, setWorktreePath] = useState(repo.path);
  const [limit, setLimit] = useState(PAGE);
  const [opened, setOpened] = useState<string | null>(null);
  const worktree = repo.worktrees.find((candidate) => candidate.path === worktreePath) ?? repo.worktrees[0];
  const log = useCommits(worktree?.path ?? null, limit, worktree?.head ?? "");

  if (!worktree) return <p className="text-sm text-muted-foreground">This repository has no worktree to read.</p>;
  const commits = log.data?.commits ?? [];

  return (
    <div className="space-y-2">
      {repo.worktrees.length > 1 && (
        <select
          className={cn(SELECT, "w-auto max-w-full")}
          aria-label="Worktree"
          value={worktree.path}
          onChange={(event) => {
            setWorktreePath(event.target.value);
            setLimit(PAGE);
            setOpened(null);
          }}
        >
          {repo.worktrees.map((candidate) => (
            <option key={candidate.path} value={candidate.path}>
              {candidate.branch ?? `detached at ${candidate.head ?? "?"}`}
              {candidate.isMain ? "" : ` (${candidate.path.split("/").pop()})`}
            </option>
          ))}
        </select>
      )}
      {log.isLoading && <p className="text-sm text-muted-foreground">Reading commits</p>}
      <ErrorText error={log.error} />
      {log.data && commits.length === 0 && <p className="text-sm text-muted-foreground">No commits yet.</p>}
      {commits.length > 0 && (
        <ul className="divide-y rounded-lg border">
          {commits.map((commit) => {
            const isOpen = commit.sha === opened;
            return (
              <li key={commit.sha} className={cn(isOpen && "bg-muted/20")}>
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() => setOpened(isOpen ? null : commit.sha)}
                  className="block w-full space-y-0.5 px-3 py-2 text-left outline-none hover:bg-muted/50 focus-visible:bg-muted/50"
                >
                  <div className="flex items-center gap-2 text-sm">
                    <ChevronRight
                      className={cn(
                        "size-3.5 shrink-0 text-muted-foreground transition-transform",
                        isOpen && "rotate-90",
                      )}
                    />
                    <span className="truncate">{commit.subject}</span>
                    {commit.refs.map((ref) => (
                      <Badge key={ref} variant="outline" className="shrink-0 font-mono">
                        {ref}
                      </Badge>
                    ))}
                    {commit.unpushed && (
                      <Badge variant="outline" className="shrink-0 text-amber-600 dark:text-amber-400">
                        not pushed
                      </Badge>
                    )}
                  </div>
                  <div className="truncate pl-5.5 text-xs text-muted-foreground">
                    <span className="font-mono">{commit.shortSha}</span> by {commit.author}, {ago(commit.date, now)} ago
                    {commit.parents.length > 1 && ", merge"}
                  </div>
                </button>
                {isOpen && <CommitView path={worktree.path} summary={commit} slug={repo.slug} now={now} />}
              </li>
            );
          })}
        </ul>
      )}
      {log.data?.more && limit < MAX_COMMITS && (
        <Button
          variant="outline"
          size="sm"
          disabled={log.isFetching}
          onClick={() => setLimit((old) => Math.min(MAX_COMMITS, old + PAGE))}
        >
          {log.isFetching ? "Reading" : "Show older commits"}
        </Button>
      )}
    </div>
  );
}

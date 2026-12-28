/**
 * The commits tab of the repo page: the newest commits of one worktree's branch, read from the
 * local clone, each with its size and, once pushed, its GitHub checks and pull requests. A commit
 * opens in place with its whole message, author and committer, parents, and the files it changed
 * with the diff of the file in focus.
 */

import {
  Check,
  ChevronRight,
  Copy,
  GitFork,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  ImageIcon,
  Search,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import { cn } from "@/lib/utils";
import { ALL_BRANCHES, parseCommitQuery } from "../../shared/commitSearch.ts";
import { imageType } from "../../shared/files.ts";
import type { CommitFile, CommitPull, CommitRemote, LocalRepo } from "../../shared/types.ts";
import {
  ago,
  openAtLine,
  RequestError,
  useBranchStats,
  useCommit,
  useCommitDiff,
  useCommitRemote,
  useCommits,
  useConfig,
  useRefs,
  worktreeBlobUrl,
} from "../api.ts";
import { layoutCommitGraph } from "../commitGraph.ts";
import { pullHref, type RepoParams } from "../route.ts";
import { focusShortcutInput, useShortcut } from "../shortcuts.ts";
import { COMMIT_GRAPH, setSetting, useSetting } from "../theme.ts";
import { CommitExplain } from "./CommitExplain.tsx";
import { CommitGraph } from "./CommitGraph.tsx";
import { DIFF_STYLE_OPTIONS, type DiffStyle, useDiffStyle } from "./Diff.tsx";
import { ErrorText } from "./form.tsx";
import { GitHubLink } from "./GitHubLink.tsx";
import { ListLoading } from "./PageLoading.tsx";
import { RichDiff } from "./RichDiff.tsx";
import { ShortcutKey } from "./ShortcutKey.tsx";
import { SuggestBox } from "./SuggestBox.tsx";
import { CheckIcon } from "./status.tsx";
import { KIND, PatchView } from "./WorktreeChanges.tsx";

/** Commits read at a time as the list approaches its end. */
const PAGE = 50;

/** Waiting time after the last key press before a search runs. */
const SEARCH_DELAY_MS = 300;

/** "+12 -3", "image" for a picture git counts no lines in, or "binary". */
export function lineCounts(additions: number | null, deletions: number | null, path = "") {
  if (additions === null || deletions === null) {
    return imageType(path) ? (
      <span className="inline-flex items-center gap-1 text-muted-foreground">
        <ImageIcon className="size-3" /> image
      </span>
    ) : (
      <span className="text-muted-foreground">binary</span>
    );
  }
  return (
    <>
      <span className="text-ok">+{additions}</span> <span className="text-bad">-{deletions}</span>
    </>
  );
}

const PULL_STATE = {
  OPEN: { Icon: GitPullRequest, className: "text-ok", label: "open" },
  DRAFT: { Icon: GitPullRequestDraft, className: "text-muted-foreground", label: "draft" },
  MERGED: { Icon: GitMerge, className: "text-merged", label: "merged" },
  CLOSED: { Icon: GitPullRequestClosed, className: "text-bad", label: "closed" },
};

/** A link to the in-app page of a pull request, with an icon for its state; `withTitle` adds its title. */
function PullLink({ slug, pull, withTitle = false }: { slug: string; pull: CommitPull; withTitle?: boolean }) {
  const { Icon, className, label } = PULL_STATE[pull.state === "OPEN" && pull.isDraft ? "DRAFT" : pull.state];
  return (
    <a
      href={pullHref(slug, pull.number)}
      title={`#${pull.number} ${pull.title} (${label})`}
      className="inline-flex min-w-0 items-center gap-1 rounded-md border px-1.5 text-xs leading-5 hover:bg-muted"
    >
      <Icon aria-label={label} className={cn("size-3.5 shrink-0", className)} />
      <span className="shrink-0 tabular-nums">#{pull.number}</span>
      {withTitle && <span className="truncate text-muted-foreground">{pull.title}</span>}
    </a>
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

/** Parts of `text` that contain `term` (any case) marked, for the subjects of search results. */
function Highlight({ text, term }: { text: string; term: string }) {
  if (!term) return <>{text}</>;
  const lower = text.toLowerCase();
  const needle = term.toLowerCase();
  const parts: ReactNode[] = [];
  let from = 0;
  for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, from)) {
    parts.push(
      text.slice(from, at),
      <mark key={at} className="rounded-sm bg-warn/30 text-inherit">
        {text.slice(at, at + term.length)}
      </mark>,
    );
    from = at + term.length;
  }
  parts.push(text.slice(from));
  return <>{parts}</>;
}

/**
 * A searchable picker of one of `choices`, in the style of the repository filter of the Issues tab:
 * the box shows the chosen one, and what is typed only narrows the list.
 */
function Picker({
  label,
  choices,
  value,
  onChoose,
  className,
}: {
  label: string;
  choices: { value: string; label: string }[];
  value: string;
  onChoose: (value: string) => void;
  className?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const current = choices.find((choice) => choice.value === value)?.label ?? "";
  return (
    <SuggestBox
      label={label}
      placeholder={current || label}
      text={draft ?? current}
      selected={current}
      options={choices.map((choice) => choice.label)}
      strict
      onType={setDraft}
      onPick={(picked) => {
        setDraft(null);
        const choice = choices.find((candidate) => candidate.label === picked);
        if (choice && choice.value !== value) onChoose(choice.value);
      }}
      onDismiss={() => setDraft(null)}
      className={className}
    />
  );
}

/** The diff of one file a commit changed, or (with `base`) the commits after `base` up to `sha`. */
export function CommitFileDiff({
  path,
  sha,
  base,
  file,
  diffStyle,
}: {
  path: string;
  sha: string;
  base?: string;
  file: CommitFile;
  diffStyle: DiffStyle;
}) {
  return (
    <RichDiff
      file={file.path}
      before={file.kind === "added" ? null : worktreeBlobUrl(path, file.path, "before", sha, "", base)}
      after={file.kind === "deleted" ? null : worktreeBlobUrl(path, file.path, "after", sha, "", base)}
      text={() => <CommitTextDiff path={path} sha={sha} base={base} file={file.path} diffStyle={diffStyle} />}
    />
  );
}

function CommitTextDiff({
  path,
  sha,
  base,
  file,
  diffStyle,
}: {
  path: string;
  sha: string;
  base?: string;
  file: string;
  diffStyle: DiffStyle;
}) {
  const diff = useCommitDiff(path, sha, file, base);
  if (diff.isLoading) return <p className="p-3 text-sm text-muted-foreground">Reading diff</p>;
  if (diff.error) return <ErrorText error={diff.error} className="p-3" />;
  return (
    <PatchView
      patch={diff.data?.patch ?? ""}
      name={file}
      diffStyle={diffStyle}
      onOpenLine={(name, line) =>
        openAtLine(path, name, line).catch((error: unknown) =>
          window.alert(`Could not open the editor: ${error instanceof Error ? error.message : String(error)}`),
        )
      }
    />
  );
}

/** One commit opened in the list. */
function CommitView({
  path,
  sha,
  unpushed,
  slug,
  githubSlug,
  remote,
  now,
}: {
  /** The worktree whose repo holds the commit. */
  path: string;
  sha: string;
  /** The commit is on no remote, so it has no page on GitHub. */
  unpushed: boolean;
  /** "owner/name" on GitHub, for a link to a commit that is pushed. */
  slug: string | null;
  /** "owner/name" when the board tracks the repo, for links to its pull requests. */
  githubSlug: string | null;
  /** What GitHub knows about the commit, once it has answered. */
  remote: CommitRemote | undefined;
  now: number;
}) {
  const commit = useCommit(path, sha);
  const [focused, setFocused] = useState<string | null>(null);
  const [diffStyle, setDiffStyle] = useDiffStyle();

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
      <CommitExplain path={path} sha={detail.sha} now={now} />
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
        {githubSlug && remote && remote.pulls.length > 0 && (
          <>
            <dt className="leading-5">{remote.pulls.length === 1 ? "Pull request" : "Pull requests"}</dt>
            <dd className="flex min-w-0 flex-col items-start gap-1">
              {remote.pulls.map((pull) => (
                <PullLink key={pull.number} slug={githubSlug} pull={pull} withTitle />
              ))}
            </dd>
          </>
        )}
      </dl>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span>
          {detail.files.length} file{detail.files.length === 1 ? "" : "s"} changed, {lineCounts(additions, deletions)}
        </span>
        {detail.parents.length > 1 && (
          <span className="text-muted-foreground">(a merge, compared with its first parent)</span>
        )}
        {slug && !unpushed && (
          <GitHubLink
            href={`https://github.com/${slug}/commit/${detail.sha}`}
            label="Open the commit on GitHub"
            size="icon-xs"
            className="ml-auto"
          />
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
                    {lineCounts(file.additions, file.deletions, file.path)}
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
                  <span className="hidden text-xs text-muted-foreground lg:inline" title="The file opens as it is now">
                    line numbers open the editor
                  </span>
                  <Segmented
                    label="Diff layout"
                    value={diffStyle}
                    options={DIFF_STYLE_OPTIONS}
                    onChange={setDiffStyle}
                  />
                </div>
                <CommitFileDiff key={open.path} path={path} sha={detail.sha} file={open} diffStyle={diffStyle} />
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** A choice per worktree, named by its branch and, for a linked worktree or another clone, its folder. */
function worktreeChoices(repo: LocalRepo): { value: string; label: string }[] {
  const taken = new Set<string>();
  return repo.worktrees.map((candidate) => {
    const branch = candidate.branch ?? `detached at ${candidate.head ?? "?"}`;
    let label = candidate.isMain && !candidate.clone ? branch : `${branch} (${candidate.path.split("/").pop()})`;
    // labels pick the worktree, so two alike get the full path
    if (taken.has(label)) label = `${branch} (${candidate.path})`;
    taken.add(label);
    return { value: candidate.path, label };
  });
}

/** Show a repository's commit history with branch selection and search. */
export function RepoCommits({
  repo,
  githubSlug,
  now,
  params,
  onParams,
}: {
  repo: LocalRepo;
  /** "owner/name" of the repo when the board tracks it on GitHub, for the checks and pull requests of pushed commits. */
  githubSlug: string | null;
  now: number;
  /** Search, worktree, branch and opened commit, from the page's address. */
  params: RepoParams;
  /** Change the address; `replace` for changes back should skip, such as typing. */
  onParams: (next: RepoParams, replace?: boolean) => void;
}) {
  const q = params.q ?? "";
  const [draft, setDraft] = useState(q);
  const searchInput = useRef<HTMLInputElement>(null);
  const filterCombo = useConfig()?.shortcuts.repoFilter[0];
  useShortcut("repoFilter", () => focusShortcutInput(searchInput.current));
  const worktreePath = params.worktree ?? repo.path;
  const worktree = repo.worktrees.find((candidate) => candidate.path === worktreePath) ?? repo.worktrees[0];
  const branchOnly = params.branchOnly === "1";
  const { log, restart } = useCommits(
    worktree?.path ?? null,
    PAGE,
    worktree?.head ?? "",
    q,
    params.ref ?? "",
    branchOnly,
  );
  const { data, fetchNextPage, hasNextPage, isFetching, isError } = log;
  const commits = useMemo(() => data?.pages.flatMap((page) => page.commits) ?? [], [data]);
  const lastPage = data?.pages.at(-1);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const target = end.current;
    if (!target || !lastPage?.more || isFetching || isError || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) void fetchNextPage({ cancelRefetch: false });
      },
      { rootMargin: "400px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [fetchNextPage, isError, isFetching, lastPage]);

  const base = useBranchStats(worktree ?? null).data?.base ?? null;
  const refs = useRefs(worktree?.path ?? null, worktree?.head ?? "");
  const pushed = useMemo(() => commits.filter((commit) => !commit.unpushed).map((commit) => commit.sha), [commits]);
  const remote = useCommitRemote(githubSlug, pushed);
  const query = parseCommitQuery(q);
  const searching = q.trim() !== "";
  const showGraph = useSetting(COMMIT_GRAPH) === "shown" && !searching;
  const graph = useMemo(
    () => (showGraph && commits.length ? layoutCommitGraph(commits, hasNextPage) : null),
    [showGraph, commits, hasNextPage],
  );
  const historyChanged = log.isFetchNextPageError && log.error instanceof RequestError && log.error.status === 409;

  // the search runs a moment after typing stops, and back skips the steps in between
  const latestOnParams = useRef(onParams);
  latestOnParams.current = onParams;
  useEffect(() => {
    if (draft === q) return;
    const timer = setTimeout(
      () => latestOnParams.current({ q: draft || undefined, commit: undefined }, true),
      SEARCH_DELAY_MS,
    );
    return () => clearTimeout(timer);
  }, [draft, q]);
  // a search changed by back or a link shows in the box
  useEffect(() => setDraft(q), [q]);

  if (!worktree) return <p className="text-sm text-muted-foreground">This repository has no worktree to read.</p>;
  const opened = params.commit ?? null;
  const openRow = opened !== null && opened.length >= 7 ? commits.findIndex(({ sha }) => sha.startsWith(opened)) : -1;
  // a linked commit that is not in the list, such as one from another branch or further back
  const linked = opened && log.data && openRow === -1 ? opened : null;
  const setOpened = (sha: string | null) => onParams({ commit: sha ?? undefined }, true);

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {repo.worktrees.length > 1 && (
          <Picker
            label="Worktree"
            choices={worktreeChoices(repo)}
            value={worktree.path}
            onChoose={(path) => {
              onParams({ worktree: path === repo.path ? undefined : path, commit: undefined, ref: undefined });
            }}
            className="w-full sm:w-auto sm:max-w-64 sm:flex-1 sm:basis-36"
          />
        )}
        <Picker
          label="Branch"
          choices={[
            { value: "", label: worktree.branch ? `${worktree.branch} (checked out)` : "HEAD (detached)" },
            { value: ALL_BRANCHES, label: "All branches" },
            ...[
              ...(refs.data?.local ?? []).filter((name) => name !== worktree.branch),
              ...(refs.data?.remote ?? []),
            ].map((name) => ({ value: name, label: name })),
          ]}
          value={params.ref ?? ""}
          onChoose={(ref) => {
            onParams({ ref: ref || undefined, commit: undefined });
          }}
          className="w-full sm:w-auto sm:max-w-56 sm:flex-1 sm:basis-36"
        />
        {(base || branchOnly) && (
          <Button
            type="button"
            size="control"
            variant="toggle"
            aria-pressed={branchOnly}
            title={`Show only the commits ${base ?? "the default branch"} does not have`}
            onClick={() => {
              onParams({ branchOnly: branchOnly ? undefined : "1", commit: undefined });
            }}
          >
            Not in {base ?? "the default branch"}
          </Button>
        )}
        <div className="flex min-w-0 flex-1 basis-56 items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref={searchInput}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") onParams({ q: draft || undefined, commit: undefined }, true);
                else if (event.key === "Escape") {
                  event.stopPropagation();
                  if (draft) setDraft("");
                  else event.currentTarget.blur();
                }
              }}
              placeholder="Search messages, a sha, or author: path: code: since: until:"
              title={
                "Words search commit messages. Narrow with author:name, path:src/file, code:text (added or removed), " +
                'since:2w, until:2026-11-01. Quote values with spaces: author:"Ann Lee". A sha opens that commit.'
              }
              aria-label="Search commits"
              className="pr-8 pl-8 pointer-coarse:h-11"
            />
            {draft ? (
              <button
                type="button"
                aria-label="Clear the search"
                onClick={() => {
                  setDraft("");
                  onParams({ q: undefined, commit: undefined }, true);
                }}
                className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            ) : (
              <span className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2">
                <ShortcutKey combo={filterCombo} does="search commits" />
              </span>
            )}
          </div>
          <label
            title={searching ? "Clear the search to use the Git graph" : "Show Git graph"}
            className={cn(
              "inline-flex size-8 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-lg border text-xs font-medium whitespace-nowrap has-focus-visible:ring-2 has-focus-visible:ring-ring has-disabled:cursor-default has-disabled:opacity-50 sm:w-auto sm:px-2.5 pointer-coarse:h-11 pointer-coarse:min-w-11",
              showGraph
                ? "border-primary bg-primary/10 text-primary hover:bg-primary/15"
                : "border-input text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            <input
              type="checkbox"
              aria-label="Show Git graph"
              className="sr-only"
              checked={showGraph}
              disabled={searching}
              onChange={(event) => setSetting(COMMIT_GRAPH, event.currentTarget.checked ? "shown" : "hidden")}
            />
            <GitFork aria-hidden="true" className="size-3.5" />
            <span className="hidden sm:inline">Graph</span>
          </label>
        </div>
      </div>
      {query.problems.map((problem) => (
        <p key={problem} className="text-xs text-bad">
          {problem}
        </p>
      ))}
      {query.code && isFetching && !log.isFetchingNextPage && (
        <p className="text-xs text-muted-foreground">Searching the changes of every commit, which takes a while.</p>
      )}
      {log.isLoading && <ListLoading label="Loading commits" />}
      {!log.isFetchNextPageError && <ErrorText error={log.error} />}
      {log.data && commits.length === 0 && (
        <p className="text-sm text-muted-foreground">
          {searching
            ? "No commits match."
            : branchOnly
              ? `Every commit here is on ${base ?? "the default branch"}.`
              : "No commits yet."}
        </p>
      )}
      {searching && commits.length > 0 && (
        <p className="text-xs text-muted-foreground">
          {commits.length}
          {hasNextPage ? "+" : ""} matching commit{commits.length === 1 && !hasNextPage ? "" : "s"}
        </p>
      )}
      {linked && (
        <div className="rounded-lg border">
          <div className="flex items-center gap-2 px-3 py-2 text-sm">
            <span className="min-w-0 flex-1 truncate">
              Commit <span className="font-mono">{linked.slice(0, 7)}</span>, not in this list
            </span>
            <Button variant="ghost" size="xs" onClick={() => setOpened(null)}>
              <X /> Close
            </Button>
          </div>
          <CommitView
            path={worktree.path}
            sha={linked}
            unpushed={false}
            slug={repo.slug}
            githubSlug={githubSlug}
            remote={remote[linked]}
            now={now}
          />
        </div>
      )}
      {commits.length > 0 && (
        <CommitGraph key={`${worktree.path}:${params.ref ?? ""}:${branchOnly}`} graph={graph} openRow={openRow}>
          {commits.map((commit, index) => {
            const isOpen = index === openRow;
            const info = remote[commit.sha];
            return (
              <li
                key={commit.sha}
                data-merge={commit.parents.length > 1 ? "" : undefined}
                className={cn(
                  isOpen ? "bg-muted/35" : "[content-visibility:auto] [contain-intrinsic-block-size:3.5rem]",
                )}
              >
                {/* the pull request links sit beside the row's button, since a link cannot be inside one */}
                <div className="flex items-center hover:bg-muted/50">
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    data-row={githubSlug ? `https://github.com/${githubSlug}/commit/${commit.sha}` : ""}
                    onClick={() => setOpened(isOpen ? null : commit.sha)}
                    className="flex h-14 min-w-0 flex-1 items-center gap-2 py-2 pr-3 pl-[calc(var(--commit-graph-width)+0.75rem)] text-left outline-none focus-visible:bg-muted/50"
                  >
                    <ChevronRight
                      className={cn(
                        "size-3.5 shrink-0 text-muted-foreground transition-transform",
                        isOpen && "rotate-90",
                      )}
                    />
                    {githubSlug && (
                      <span className="flex size-4 shrink-0">{info && <CheckIcon state={info.checks} />}</span>
                    )}
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center gap-2 text-sm">
                        <span className="truncate">
                          <Highlight text={commit.subject} term={query.text} />
                        </span>
                        {commit.refs.length > 0 && (
                          <span
                            className="flex max-w-1/2 shrink-0 gap-1 overflow-hidden"
                            title={commit.refs.join(", ")}
                          >
                            {commit.refs.map((ref) => (
                              <Badge key={ref} variant="outline" className="shrink-0 font-mono">
                                {ref}
                              </Badge>
                            ))}
                          </span>
                        )}
                        {commit.unpushed && (
                          <Badge variant="outline" className="shrink-0 text-warn">
                            not pushed
                          </Badge>
                        )}
                      </div>
                      <div className="flex items-center gap-3 text-xs text-muted-foreground">
                        <span className="min-w-0 flex-1 truncate">
                          <span className="font-mono">{commit.shortSha}</span> by {commit.author},{" "}
                          {ago(commit.date, now)} ago
                          {commit.parents.length > 1 && ", merge"}
                        </span>
                        <span className="shrink-0 font-mono tabular-nums">
                          {commit.fileCount} file{commit.fileCount === 1 ? "" : "s"}{" "}
                          {lineCounts(commit.additions, commit.deletions)}
                        </span>
                      </div>
                    </div>
                  </button>
                  {githubSlug && info && info.pulls.length > 0 && (
                    <div className="flex shrink-0 gap-1 pr-3">
                      {info.pulls.map((pull) => (
                        <PullLink key={pull.number} slug={githubSlug} pull={pull} />
                      ))}
                    </div>
                  )}
                </div>
                {isOpen && (
                  <div className="pl-(--commit-graph-width)">
                    <CommitView
                      path={worktree.path}
                      sha={commit.sha}
                      unpushed={commit.unpushed}
                      slug={repo.slug}
                      githubSlug={githubSlug}
                      remote={info}
                      now={now}
                    />
                  </div>
                )}
              </li>
            );
          })}
        </CommitGraph>
      )}
      {hasNextPage && (
        <div ref={end} className="space-y-2">
          {log.isFetchNextPageError && <ErrorText error={log.error} />}
          <Button
            variant="outline"
            size="sm"
            disabled={isFetching}
            onClick={() => {
              if (historyChanged) void restart();
              else void fetchNextPage({ cancelRefetch: false });
            }}
          >
            {isFetching
              ? "Reading"
              : historyChanged
                ? "Reload history"
                : searching
                  ? "Show more matches"
                  : "Show older commits"}
          </Button>
        </div>
      )}
    </div>
  );
}

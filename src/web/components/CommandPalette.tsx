/**
 * Quick search over repos, open pull requests and issues of the board, opened with a shortcut ("/"
 * or Cmd+K unless changed). A query that starts with "commits:" searches the history of every repo.
 * On a repo page it also offers to create a pull request from each of its branches that can have one.
 * The welcome tour and what's new can be opened from here too.
 */

import {
  CircleDot,
  FolderGit2,
  GitCommitHorizontal,
  GitPullRequest,
  GitPullRequestArrow,
  type LucideIcon,
  Search,
  Sparkles,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { canOpenPull, type RepoRow } from "../../shared/board.ts";
import { APP_NAME, type RepoCommitMatches } from "../../shared/types.ts";
import { ago, useCommitSearch } from "../api.ts";
import { pullHref, repoHref } from "../route.ts";

/** Results shown at most; typing more narrows them down. */
const MAX_RESULTS = 50;

export interface PaletteItem {
  id: string;
  kind: "repo" | "pull" | "issue" | "commit" | "action" | "dialog";
  title: string;
  /** Muted text after the title: the repo, the number. */
  detail: string;
  href: string;
}

const ICON: Record<PaletteItem["kind"], LucideIcon> = {
  repo: FolderGit2,
  pull: GitPullRequest,
  issue: CircleDot,
  commit: GitCommitHorizontal,
  action: GitPullRequestArrow,
  dialog: Sparkles,
};

/** A dialog of the app, opened by its id. */
export type PaletteDialog = "tour" | "whats-new";

/** Items that open a dialog instead of following an href; last, so they are found by typing. */
export const DIALOG_ITEMS: (PaletteItem & { id: PaletteDialog })[] = [
  { id: "tour", kind: "dialog", title: "Welcome tour", detail: `What ${APP_NAME} can do`, href: "" },
  { id: "whats-new", kind: "dialog", title: "What's new", detail: "Recent changes", href: "" },
];

/** "Create pull request" for each worktree of a repo whose branch can have one. */
export function pullActions(row: RepoRow | null): PaletteItem[] {
  const local = row?.local;
  if (!row || !local) return [];
  return local.worktrees
    .filter((worktree) => canOpenPull(local, worktree, row.remote))
    .map((worktree) => ({
      id: `action:pull:${worktree.path}`,
      kind: "action",
      title: `Create pull request from ${worktree.branch}`,
      detail: `${row.owner}/${row.name}`,
      href: repoHref(row.key, { tab: "worktrees", newPull: worktree.path }),
    }));
}

/** The prefix that turns the palette into a search of every repo's commits. */
const COMMITS_PREFIX = /^commits?:\s*/i;
const SEARCH_DELAY_MS = 300;

/** The commit search in a palette query, or null when the query is not one. */
export function commitSearchOf(query: string): string | null {
  return COMMITS_PREFIX.test(query) ? query.replace(COMMITS_PREFIX, "").trim() : null;
}

/** Commits found across repos as palette items, newest first; each opens in its repo's commits tab. */
export function commitItems(matches: RepoCommitMatches[], rows: RepoRow[], now: number): PaletteItem[] {
  const items: (PaletteItem & { date: string })[] = [];
  for (const match of matches) {
    const row = rows.find((candidate) => candidate.local?.path === match.path);
    if (!row) continue;
    for (const commit of match.commits) {
      items.push({
        id: `commit:${row.key}:${commit.sha}`,
        kind: "commit",
        title: commit.subject,
        detail: `${row.owner}/${row.name} ${commit.shortSha}, ${commit.author}, ${ago(commit.date, now)} ago`,
        href: repoHref(row.key, { tab: "commits", commit: commit.sha }),
        date: commit.date,
      });
    }
  }
  return items.sort((a, b) => b.date.localeCompare(a.date)).map(({ date: _date, ...item }) => item);
}

/** Every repo, open pull request and open issue the board knows, repos first. */
export function paletteItems(rows: RepoRow[]): PaletteItem[] {
  const repos: PaletteItem[] = [];
  const pulls: PaletteItem[] = [];
  const issues: PaletteItem[] = [];
  for (const row of rows) {
    const name = `${row.owner}/${row.name}`;
    repos.push({
      id: `repo:${row.key}`,
      kind: "repo",
      title: name,
      detail: row.local?.path ?? "",
      href: repoHref(row.key),
    });
    for (const pull of row.remote?.pulls ?? []) {
      pulls.push({
        id: `pull:${pull.url}`,
        kind: "pull",
        title: pull.title,
        detail: `${name} #${pull.number}`,
        href: pullHref(row.remote?.slug ?? name, pull.number),
      });
    }
    for (const issue of row.remote?.issues ?? []) {
      issues.push({
        id: `issue:${issue.url}`,
        kind: "issue",
        title: issue.title,
        detail: `${name} #${issue.number}`,
        href: issue.url,
      });
    }
  }
  return [...repos, ...pulls, ...issues];
}

/**
 * Items whose title and detail contain every word of the query, in any order. Items matched in
 * the title come before those matched only in the detail; otherwise the input order is kept.
 */
export function searchItems(items: PaletteItem[], query: string): PaletteItem[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return items.slice(0, MAX_RESULTS);
  const inTitle: PaletteItem[] = [];
  const inDetail: PaletteItem[] = [];
  for (const item of items) {
    const title = item.title.toLowerCase();
    const text = `${title} ${item.detail.toLowerCase()}`;
    if (!words.every((word) => text.includes(word))) continue;
    (words.every((word) => title.includes(word)) ? inTitle : inDetail).push(item);
  }
  return [...inTitle, ...inDetail].slice(0, MAX_RESULTS);
}

function go(item: PaletteItem): void {
  if (item.href.startsWith("#")) window.location.hash = item.href;
  else window.open(item.href, "_blank", "noreferrer");
}

export function CommandPalette({
  open,
  rows,
  current,
  onClose,
  onDialog,
}: {
  open: boolean;
  rows: RepoRow[];
  /** The repo of the page shown, whose actions come first. */
  current: RepoRow | null;
  onClose: () => void;
  /** Open one of the app's dialogs. */
  onDialog: (id: PaletteDialog) => void;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const items = useMemo(() => [...pullActions(current), ...paletteItems(rows), ...DIALOG_ITEMS], [current, rows]);
  const commitQuery = commitSearchOf(query);
  const [commitSearch, setCommitSearch] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setCommitSearch(commitQuery ?? ""), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [commitQuery]);
  const commits = useCommitSearch(commitQuery === null ? "" : commitSearch);
  const results = useMemo(
    () =>
      commitQuery === null
        ? searchItems(items, query)
        : commitItems(commits.data ?? [], rows, Date.now()).slice(0, MAX_RESULTS),
    [items, query, commitQuery, commits.data, rows],
  );

  // a fresh search each time it opens
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActive(0);
  }, [open]);
  useEffect(() => {
    list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = (item: PaletteItem | undefined) => {
    if (!item) return;
    onClose();
    if (item.kind === "dialog") onDialog(item.id as PaletteDialog);
    else go(item);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        showCloseButton={false}
        className="top-[15%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-xl data-open:zoom-in-100"
      >
        <DialogTitle className="sr-only">Search</DialogTitle>
        <DialogDescription className="sr-only">Repositories, pull requests and issues on the board</DialogDescription>
        <div className="flex items-center gap-2 border-b px-3">
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") setActive((index) => Math.min(index + 1, results.length - 1));
              else if (event.key === "ArrowUp") setActive((index) => Math.max(index - 1, 0));
              else if (event.key === "Enter") choose(results[active]);
              else return;
              event.preventDefault();
            }}
            placeholder="Search repositories, pull requests and issues; commits: to search history"
            aria-label="Search"
            aria-controls="palette-results"
            aria-activedescendant={results[active] ? `palette-${active}` : undefined}
            className="h-11 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
          <kbd className="rounded border px-1.5 text-[10px] text-muted-foreground">esc</kbd>
        </div>
        <div
          id="palette-results"
          ref={list}
          role="listbox"
          aria-label="Results"
          className="max-h-96 overflow-y-auto py-1"
        >
          {results.map((item, index) => {
            const Icon = ICON[item.kind];
            return (
              <div
                key={item.id}
                id={`palette-${index}`}
                data-index={index}
                role="option"
                aria-selected={index === active}
                tabIndex={-1}
                onMouseMove={() => setActive(index)}
                onClick={() => choose(item)}
                onKeyDown={(event) => event.key === "Enter" && choose(item)}
                className={cn(
                  "flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm",
                  index === active && "bg-muted",
                )}
              >
                <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate">{item.title}</span>
                <span
                  className={cn(
                    "ml-auto truncate pl-2 text-xs text-muted-foreground",
                    item.kind === "commit" ? "max-w-[50%]" : "shrink-0",
                  )}
                >
                  {item.kind === "repo" ? "" : item.detail}
                </span>
              </div>
            );
          })}
          {results.length === 0 && (
            <p className="px-3 py-6 text-center text-sm text-muted-foreground">
              {commitQuery === null
                ? "No matches."
                : !commitQuery
                  ? "Type words from a commit message, or author:, path:, code:, since:"
                  : commits.isFetching || commitSearch !== commitQuery
                    ? "Searching every repository"
                    : commits.error
                      ? commits.error.message
                      : "No commits match."}
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

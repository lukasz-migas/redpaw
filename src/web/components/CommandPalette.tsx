/**
 * Quick search and commands, opened with a shortcut ("/" or Cmd+K unless changed). It finds repos,
 * open pull requests and issues of the board, and runs commands: pull, push and fetch a repo, open
 * it in the editor or terminal, open its latest failed run, the shortcut actions of the settings,
 * and "fetch all" and "pull all". A query that starts with "commits:" searches the history of every
 * repo. On the page of a repo, or of one of its pull requests or runs, that repo's actions come
 * first: for each of its worktrees, creating a pull request from each branch that can have one, and
 * checking out each of its open pull requests. With an empty query the items chosen last come first.
 * Cmd+Enter opens an item on GitHub and Shift+Enter copies its link. The welcome tour and what's new
 * open from here too.
 */

import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  CircleDot,
  CircleX,
  CloudDownload,
  Code,
  Command,
  Copy,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  GitPullRequestArrow,
  Layers,
  type LucideIcon,
  Search,
  Sparkles,
  SquareTerminal,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { canOpenPull, type RepoRow } from "../../shared/board.ts";
import {
  APP_NAME,
  type RepoCommitMatches,
  type RepoGroup,
  type RepoRun,
  SHORTCUT_ACTIONS,
  type ShortcutAction,
  type Shortcuts,
  shortcutScope,
  type WorktreeState,
} from "../../shared/types.ts";
import { ago, fetchRepoRuns, post, useCommitSearch } from "../api.ts";
import { issueHref, navigate, pullHref, repoHref, runHref, type SearchTab } from "../route.ts";
import { formatCombo } from "../shortcuts.ts";
import { dismissToast, showToast, toastWhile } from "../toast.ts";

/** Results shown at most; typing more narrows them down. */
const MAX_RESULTS = 50;

export interface PaletteItem {
  id: string;
  kind: "repo" | "pull" | "issue" | "commit" | "action" | "dialog" | "command";
  title: string;
  /** Muted text after the title: the repo, the number. */
  detail: string;
  /** Where the item leads; empty for a dialog or a command. */
  href: string;
  /** Its page on github.com, opened by Cmd+Enter and copied by Shift+Enter. */
  url?: string;
  /** The key of the shortcut that does the same, as the user reads it. */
  keys?: string;
  /** What choosing a "command" item does. */
  command?: PaletteCommand;
}

/** A git operation the server runs on one worktree (pull, push) or on its repo (fetch). */
export type GitOperation = "pull" | "push" | "fetch";

/** What a "command" item does. `name` says what it acts on, in the toasts it shows. */
export type PaletteCommand =
  | { type: "git"; operation: GitOperation; path: string; name: string }
  | { type: "open"; target: "editor" | "terminal"; app: string; path: string; name: string }
  | { type: "failedRun"; slug: string; name: string }
  | { type: "copy"; text: string; what: string }
  | { type: "checkout"; slug: string; number: number; name: string }
  | { type: "shortcut"; action: ShortcutAction }
  | { type: "bulk"; action: "fetch" | "pull" }
  | { type: "group"; name: string | null };

/** The apps chosen in the settings for "open in", by name. */
export interface OpenApps {
  editor: string;
  terminal: string;
}

const ICON: Record<PaletteItem["kind"], LucideIcon> = {
  repo: FolderGit2,
  pull: GitPullRequest,
  issue: CircleDot,
  commit: GitCommitHorizontal,
  action: GitPullRequestArrow,
  dialog: Sparkles,
  command: Command,
};

const GIT_ICON: Record<GitOperation, LucideIcon> = { pull: ArrowDown, push: ArrowUp, fetch: CloudDownload };

function iconOf(item: PaletteItem): LucideIcon {
  const command = item.command;
  if (command?.type === "git") return GIT_ICON[command.operation];
  if (command?.type === "open") return command.target === "editor" ? Code : SquareTerminal;
  if (command?.type === "failedRun") return CircleX;
  if (command?.type === "bulk") return GIT_ICON[command.action];
  if (command?.type === "copy") return Copy;
  if (command?.type === "checkout") return GitBranch;
  if (command?.type === "group") return Layers;
  return ICON[item.kind];
}

const GIT_TEXT: Record<GitOperation, { verb: string; busy: string; done: string }> = {
  pull: { verb: "Pull", busy: "Pulling", done: "Pulled" },
  push: { verb: "Push", busy: "Pushing", done: "Pushed" },
  fetch: { verb: "Fetch", busy: "Fetching", done: "Fetched" },
};

/** A dialog of the app, opened by its id. */
export type PaletteDialog = "tour" | "whats-new" | "groups" | "drafts" | "run-workflow";

/** Items that open a dialog instead of following an href; last, so they are found by typing. */
export const DIALOG_ITEMS: (PaletteItem & { id: PaletteDialog })[] = [
  { id: "tour", kind: "dialog", title: "Welcome tour", detail: `What ${APP_NAME} can do`, href: "" },
  { id: "whats-new", kind: "dialog", title: "What's new", detail: "Recent changes", href: "" },
  { id: "drafts", kind: "dialog", title: "Drafts", detail: "Resume or discard unsent text", href: "" },
  { id: "run-workflow", kind: "dialog", title: "Run workflow", detail: "Start a GitHub Actions workflow", href: "" },
];

/**
 * Commands that narrow the board to each repo group other than the one shown, back to every repo
 * when a group is shown, and one that opens the settings of the groups.
 */
export function groupItems(groups: readonly RepoGroup[], current: string | null): PaletteItem[] {
  const items: PaletteItem[] = groups
    .filter((group) => group.name !== current)
    .map((group) => ({
      id: `command:group:${group.name}`,
      kind: "command",
      title: `Show group ${group.name}`,
      detail: "repository group",
      href: "",
      command: { type: "group", name: group.name },
    }));
  if (current !== null) {
    items.unshift({
      id: "command:group:",
      kind: "command",
      title: "Show all repositories",
      detail: `instead of ${current}`,
      href: "",
      command: { type: "group", name: null },
    });
  }
  items.push({
    id: "groups",
    kind: "dialog",
    title: groups.length === 0 ? "Create a repository group" : "Edit repository groups",
    detail: "settings",
    href: "",
  });
  return items;
}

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

/** The branch of a worktree and how far it is from its upstream: "main, 2 ahead, 1 behind". */
function syncDetail(worktree: WorktreeState): string {
  const parts = [worktree.branch ?? worktree.head ?? ""];
  if (worktree.ahead > 0) parts.push(`${worktree.ahead} ahead`);
  if (worktree.behind > 0) parts.push(`${worktree.behind} behind`);
  if (worktree.ahead === 0 && worktree.behind === 0) parts.push("up to date");
  return parts.filter(Boolean).join(", ");
}

/**
 * Commands for one repo: pull and push (for a worktree with an upstream branch), open in the
 * editor and terminal, fetch (for a clone with a remote), and open its latest failed run (for a
 * repo on GitHub). Pull, push and open act on the main worktree, or on each worktree with
 * `everyWorktree`; the title names the branch of any worktree but the main one.
 */
export function repoActions(row: RepoRow, apps: OpenApps, everyWorktree: boolean): PaletteItem[] {
  const repo = `${row.owner}/${row.name}`;
  const items: PaletteItem[] = [];
  const local = row.local;
  if (local) {
    const worktrees = local.worktrees.filter(
      (worktree) => !worktree.error && (everyWorktree || worktree.path === local.path),
    );
    for (const worktree of worktrees) {
      const name =
        worktree.path === local.path ? repo : `${repo} (${worktree.branch ?? worktree.head ?? worktree.path})`;
      const operations: GitOperation[] = worktree.upstream ? ["pull", "push"] : [];
      for (const operation of operations) {
        items.push({
          id: `command:${operation}:${worktree.path}`,
          kind: "command",
          title: `${GIT_TEXT[operation].verb} ${name}`,
          detail: syncDetail(worktree),
          href: "",
          command: { type: "git", operation, path: worktree.path, name },
        });
      }
      for (const target of ["editor", "terminal"] as const) {
        items.push({
          id: `command:open-${target}:${worktree.path}`,
          kind: "command",
          title: `Open ${name} in ${apps[target]}`,
          detail: worktree.path,
          href: "",
          command: { type: "open", target, app: apps[target], path: worktree.path, name },
        });
      }
      items.push({
        id: `command:copy-path:${worktree.path}`,
        kind: "command",
        title: `Copy path of ${name}`,
        detail: worktree.path,
        href: "",
        command: { type: "copy", text: worktree.path, what: "the path" },
      });
      if (worktree.branch) {
        items.push({
          id: `command:copy-branch:${worktree.path}`,
          kind: "command",
          title: `Copy branch of ${name}`,
          detail: worktree.branch,
          href: "",
          command: { type: "copy", text: worktree.branch, what: "the branch name" },
        });
      }
    }
    if (local.origin) {
      items.push({
        id: `command:fetch:${local.path}`,
        kind: "command",
        title: `Fetch ${repo}`,
        detail: "every remote",
        href: "",
        command: { type: "git", operation: "fetch", path: local.path, name: repo },
      });
    }
  }
  if (row.remote && !row.remote.error) {
    items.push({
      id: `command:failed-run:${row.key}`,
      kind: "command",
      title: `Open latest failed run of ${repo}`,
      detail: "GitHub Actions",
      href: "",
      command: { type: "failedRun", slug: row.remote.slug, name: repo },
    });
  }
  return items;
}

/**
 * "Check out" for each open pull request of a repo with a clone here. With `shown`, the number of
 * the pull request on the page, that one comes first as "Check out this pull request".
 */
export function checkoutActions(row: RepoRow, shown: number | null): PaletteItem[] {
  const remote = row.remote;
  if (!row.local || !remote) return [];
  const items = remote.pulls.map(
    (pull): PaletteItem => ({
      id: `command:checkout:${remote.slug}#${pull.number}`,
      kind: "command",
      title: pull.number === shown ? "Check out this pull request" : `Check out #${pull.number} ${pull.title}`,
      detail: `${row.owner}/${row.name} ${pull.headRef}`,
      href: "",
      command: { type: "checkout", slug: remote.slug, number: pull.number, name: `#${pull.number}` },
    }),
  );
  return [
    ...items.filter((item) => item.title === "Check out this pull request"),
    ...items.filter((item) => item.title !== "Check out this pull request"),
  ];
}

/** Shortcut actions that act on the repo shown, and the id of the palette item that does the same. */
const REPO_COMMANDS: Partial<Record<ShortcutAction, (row: RepoRow) => string>> = {
  repoPull: (row) => `command:pull:${row.local?.path}`,
  repoPush: (row) => `command:push:${row.local?.path}`,
  repoFetch: (row) => `command:fetch:${row.local?.path}`,
  repoFailedRun: (row) => `command:failed-run:${row.key}`,
  repoOpenEditor: (row) => `command:open-editor:${row.local?.path}`,
  repoOpenTerminal: (row) => `command:open-terminal:${row.local?.path}`,
};

/**
 * The palette item a "repo shown" shortcut stands for, such as "Pull org/app" for `repoPull`, or
 * null when the action is not one of them or does not apply to the repo (a pull without an upstream).
 */
export function repoShortcutItem(action: ShortcutAction, row: RepoRow | null, apps: OpenApps): PaletteItem | null {
  const id = REPO_COMMANDS[action];
  if (!id || !row) return null;
  return repoActions(row, apps, false).find((item) => item.id === id(row)) ?? null;
}

/** Whether an action is one of the shortcuts for a command on the repo shown. */
export function isRepoCommand(action: ShortcutAction): boolean {
  return action in REPO_COMMANDS;
}

/** Shortcut actions that only make sense on a part of a page, so they are not offered as commands. */
const PAGE_BOUND = new Set<ShortcutAction>([
  "search",
  "back",
  "explainFailure",
  "writeCommitMessage",
  "nextRow",
  "previousRow",
  "openRowOnGitHub",
  "queueDone",
  "queueSnooze",
  "tickRow",
  "tickedClose",
  "tickedComment",
  "tickedLabels",
  "tickedAssignees",
  "pullViewed",
  "pullNextUnviewed",
  "pullNextThread",
  "listMerge",
]);

/**
 * The shortcut actions of the settings as commands, each with its first key, then "fetch all" and
 * "pull all". The repo page's own (its tabs) are there only `onRepoPage`, those of a pull request
 * only `onPullPage`, and the filters available on the active `listTab`.
 */
export function appCommands(
  shortcuts: Shortcuts,
  {
    onRepoPage = false,
    onPullPage = false,
    listTab,
  }: { onRepoPage?: boolean; onPullPage?: boolean; listTab?: SearchTab },
): PaletteItem[] {
  const items: PaletteItem[] = [];
  for (const [action, title] of Object.entries(SHORTCUT_ACTIONS) as [ShortcutAction, string][]) {
    // the issue page's own act on the issue shown, which the palette does not know; the repo
    // commands are items of the repo already
    if (PAGE_BOUND.has(action) || shortcutScope(action) === "issue" || isRepoCommand(action)) continue;
    if (action === "filter" && onRepoPage) continue;
    if (shortcutScope(action) === "repo" && !onRepoPage) continue;
    if (shortcutScope(action) === "pull" && !onPullPage) continue;
    if (shortcutScope(action) === "list" && (!listTab || (action === "listMerged" && listTab !== "pulls"))) continue;
    const combo = shortcuts[action]?.[0];
    items.push({
      id: `command:shortcut:${action}`,
      kind: "command",
      title,
      detail: combo ? formatCombo(combo) : "",
      href: "",
      command: { type: "shortcut", action },
    });
  }
  for (const action of ["fetch", "pull"] as const) {
    items.push({
      id: `command:bulk:${action}`,
      kind: "command",
      title: `${GIT_TEXT[action].verb} all repositories`,
      detail: "asks first",
      href: "",
      command: { type: "bulk", action },
    });
  }
  return items;
}

/** Where the palette is opened: the repo of the page, and what the page is. */
export interface PaletteContext {
  /** The repo the page is about (a repo page, or one of its pull requests, runs or issues). */
  current: RepoRow | null;
  /** On the repo's own page, where its tab shortcuts work. */
  onRepoPage: boolean;
  /** The number of the pull request on the page, if it is one. */
  pull: number | null;
  /** The active pull request or issue list, where its filter shortcuts work. */
  listTab?: SearchTab;
  readOnly?: boolean;
}

/**
 * Everything the palette offers, in the order shown before typing narrows it down: the actions of
 * the repo on the page, repos, pull requests, issues, commands of the app, the actions of every
 * other repo, then the dialogs. Actions of the repo shown carry the key of the matching shortcut.
 */
export function allItems(
  rows: RepoRow[],
  context: PaletteContext,
  shortcuts: Shortcuts,
  apps: OpenApps,
  groups: readonly RepoGroup[] = [],
  currentGroup: string | null = null,
): PaletteItem[] {
  const { current } = context;
  const others = rows.filter((row) => row.key !== current?.key);
  const keyed = new Map<string, string>();
  if (current && context.onRepoPage) {
    for (const [action, id] of Object.entries(REPO_COMMANDS) as [ShortcutAction, (row: RepoRow) => string][]) {
      const combo = shortcuts[action]?.[0];
      if (combo) keyed.set(id(current), formatCombo(combo));
    }
  }
  const currentItems = current
    ? [...pullActions(current), ...checkoutActions(current, context.pull), ...repoActions(current, apps, true)]
    : [];
  return [
    ...currentItems.map((item) => (keyed.has(item.id) ? { ...item, keys: keyed.get(item.id) } : item)),
    ...paletteItems(rows),
    ...appCommands(shortcuts, {
      onRepoPage: context.onRepoPage,
      onPullPage: context.pull !== null,
      listTab: context.listTab,
    }),
    ...groupItems(groups, currentGroup),
    ...others.flatMap((row) => repoActions(row, apps, false)),
    ...DIALOG_ITEMS.filter(
      (item) =>
        item.id !== "run-workflow" || (!context.readOnly && rows.some((row) => row.remote && !row.remote.isArchived)),
    ),
  ];
}

/** Items chosen at most, remembered in this browser. */
export const MAX_RECENT = 5;
const RECENT_KEY = "redpaw-palette-recent";

/** Ids of the items chosen last, newest first. */
function readRecent(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

/** Remember that an item was chosen. */
function rememberRecent(id: string): void {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(withRecentId(readRecent(), id)));
  } catch {
    // not remembered; storage is blocked
  }
}

/** The recent ids after choosing `id`: it comes first, once, and the oldest beyond MAX_RECENT go. */
export function withRecentId(recent: string[], id: string): string[] {
  return [id, ...recent.filter((other) => other !== id)].slice(0, MAX_RECENT);
}

/** The items of `recent` ids that still exist, in that order; gone ones (a merged pull request) are skipped. */
export function recentItems(items: PaletteItem[], recent: string[]): PaletteItem[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  return recent.map((id) => byId.get(id)).filter((item) => item !== undefined);
}

/** Copy text, saying in a toast whether it worked. */
async function copyText(text: string, what: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    showToast("success", `Copied ${what}`);
  } catch {
    // no clipboard on a page that is not secure, such as a plain http address on the network
    showToast("error", `Could not copy ${what}: the browser allows it only on a secure page`);
  }
}

/**
 * Run a command that acts on a repo (git, open, failed run, copy, checkout); the palette and the
 * shortcuts of the repo shown both come here. Its outcome shows in a toast.
 */
export function runRepoCommand(command: PaletteCommand, client: QueryClient): void {
  if (command.type === "git") {
    const text = GIT_TEXT[command.operation];
    void toastWhile(
      () => post(`/api/git/${command.operation}`, { path: command.path }),
      `${text.busy} ${command.name}`,
      `${text.done} ${command.name}`,
      { history: true },
    );
  } else if (command.type === "open") {
    void toastWhile(
      () => post("/api/open", { path: command.path, target: command.target }),
      `Opening ${command.name} in ${command.app}`,
      `Opened ${command.name} in ${command.app}`,
    );
  } else if (command.type === "failedRun") void openLatestFailedRun(client, command.slug, command.name);
  else if (command.type === "copy") void copyText(command.text, command.what);
  else if (command.type === "checkout") {
    void toastWhile(
      () => post("/api/pull/checkout", { slug: command.slug, number: command.number }),
      `Checking out ${command.name}`,
      `Checked out ${command.name}`,
      { history: true },
    );
  }
}

/** Conclusions of a run that failed. */
const FAILED = new Set(["failure", "timed_out", "startup_failure"]);

/** The newest run that failed, if any. */
export function latestFailedRun(runs: RepoRun[]): RepoRun | undefined {
  return runs
    .filter((run) => FAILED.has(run.conclusion ?? ""))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
}

/** Open the page of a repo's latest failed run, or say there is none among its recent runs. */
async function openLatestFailedRun(client: QueryClient, slug: string, name: string): Promise<void> {
  const id = showToast("loading", `Looking for failed runs of ${name}`);
  try {
    const runs = await fetchRepoRuns(client, slug);
    const run = latestFailedRun(runs);
    if (!run) {
      showToast("info", `No failed run among the last ${runs.length} runs of ${name}`, id);
      return;
    }
    dismissToast(id);
    navigate(runHref(slug, run.id));
  } catch (error) {
    showToast("error", error instanceof Error ? error.message : String(error), id);
  }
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
        url: slugOf(row) ? `https://github.com/${slugOf(row)}/commit/${commit.sha}` : undefined,
        date: commit.date,
      });
    }
  }
  return items.sort((a, b) => b.date.localeCompare(a.date)).map(({ date: _date, ...item }) => item);
}

/** "owner/name" of a repo on GitHub, or null for a local-only clone. */
function slugOf(row: RepoRow): string | null {
  return row.remote?.slug ?? row.local?.slug ?? null;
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
      url: slugOf(row) ? `https://github.com/${slugOf(row)}` : undefined,
    });
    for (const pull of row.remote?.pulls ?? []) {
      pulls.push({
        id: `pull:${pull.url}`,
        kind: "pull",
        title: pull.title,
        detail: `${name} #${pull.number}`,
        href: pullHref(row.remote?.slug ?? name, pull.number),
        url: pull.url,
      });
    }
    for (const issue of row.remote?.issues ?? []) {
      issues.push({
        id: `issue:${issue.url}`,
        kind: "issue",
        title: issue.title,
        detail: `${name} #${issue.number}`,
        href: issueHref(row.remote?.slug ?? name, issue.number),
        url: issue.url,
      });
    }
  }
  return [...repos, ...pulls, ...issues];
}

/**
 * Items whose title and detail contain every word of the query, in any order. Items matched in
 * the title come before those matched only in the detail; otherwise the input order is kept.
 */
const NUMBER_QUERY = /^\s*(?:([\w.-]+\/[\w.-]+))?#(\d+)\s*$/;

/**
 * An item that opens any issue or pull request by number, for a query such as "owner/repo#12", or
 * "#12" in the repo of the page shown. The board only knows the newest open ones; this reaches the
 * rest, closed ones too. Null when the query is not a number or the repo is not on the board.
 */
export function numberItem(query: string, rows: RepoRow[], current: RepoRow | null): PaletteItem | null {
  const match = NUMBER_QUERY.exec(query);
  if (!match) return null;
  const wanted = match[1]?.toLowerCase();
  const row = wanted ? rows.find((candidate) => candidate.remote?.slug.toLowerCase() === wanted) : current;
  const slug = row?.remote?.slug;
  if (!slug) return null;
  const number = Number(match[2]);
  return {
    id: `number:${slug}#${number}`,
    kind: "issue",
    title: `Open #${number}`,
    detail: `${slug}, issue or pull request`,
    href: issueHref(slug, number),
    // GitHub sends an issue address that is a pull request on to the pull request
    url: `https://github.com/${slug}/issues/${number}`,
  };
}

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

/**
 * Where the highlight is among `results`: the item with `activeId`, or the first for null. An id no
 * longer listed, after a live update of the board, highlights nothing (-1), so Enter cannot run
 * another item in its place.
 */
export function activeIndex(results: readonly PaletteItem[], activeId: string | null): number {
  if (activeId === null) return results.length > 0 ? 0 : -1;
  return results.findIndex((item) => item.id === activeId);
}

/**
 * The id to highlight after an arrow key (`step` 1 down, -1 up), staying at the ends. From no
 * highlight, either key goes to the first result.
 */
export function stepActive(results: readonly PaletteItem[], activeId: string | null, step: 1 | -1): string | null {
  const index = activeIndex(results, activeId);
  const next = index < 0 ? 0 : Math.min(Math.max(index + step, 0), results.length - 1);
  return results[next]?.id ?? activeId;
}

function go(item: PaletteItem): void {
  if (item.href.startsWith("#")) window.location.hash = item.href;
  else window.open(item.href, "_blank", "noreferrer");
}

export function CommandPalette({
  open,
  rows,
  context,
  shortcuts,
  apps,
  onClose,
  onDialog,
  onShortcut,
  onBulk,
  groups = [],
  currentGroup = null,
  onGroup,
}: {
  open: boolean;
  rows: RepoRow[];
  /** Where it is opened; the actions of the repo shown come first. */
  context: PaletteContext;
  shortcuts: Shortcuts;
  apps: OpenApps;
  onClose: () => void;
  /** Open one of the app's dialogs. */
  onDialog: (id: PaletteDialog) => void;
  /** Do what the shortcut of an action does. */
  onShortcut: (action: ShortcutAction) => void;
  /** Open the confirmation of "fetch all" or "pull all". */
  onBulk: (action: "fetch" | "pull") => void;
  /** The user's repo groups, and the one the board shows, by name. */
  groups?: readonly RepoGroup[];
  currentGroup?: string | null;
  /** Narrow the board to a group, or show every repo for null. */
  onGroup?: (name: string | null) => void;
}) {
  const [query, setQuery] = useState("");
  // the highlighted item by id, so a live update that moves the results does not move the highlight
  const [activeId, setActiveId] = useState<string | null>(null);
  // whether the user moved the highlight (arrows or mouse) since the query last changed
  const picked = useRef(false);
  const pick = (id: string | null) => {
    picked.current = true;
    setActiveId(id);
  };
  const list = useRef<HTMLDivElement>(null);
  const queryClient = useQueryClient();
  const { current } = context;
  const items = useMemo(
    () => allItems(rows, context, shortcuts, apps, groups, currentGroup),
    [rows, context, shortcuts, apps, groups, currentGroup],
  );
  // read when it opens, so the list does not change under the cursor
  const [recent, setRecent] = useState<string[]>([]);
  const commitQuery = commitSearchOf(query);
  const [commitSearch, setCommitSearch] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setCommitSearch(commitQuery ?? ""), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [commitQuery]);
  const commits = useCommitSearch(commitQuery === null ? "" : commitSearch);
  // before typing, the items chosen last come first
  const recentShown = useMemo(() => (query.trim() === "" ? recentItems(items, recent) : []), [items, recent, query]);
  const results = useMemo(() => {
    if (commitQuery !== null) return commitItems(commits.data ?? [], rows, Date.now()).slice(0, MAX_RESULTS);
    const recentIds = new Set(recentShown.map((item) => item.id));
    const rest = items.filter((item) => !recentIds.has(item.id));
    return [...recentShown, numberItem(query, rows, current), ...searchItems(rest, query)]
      .filter((item) => item !== null)
      .slice(0, MAX_RESULTS);
  }, [items, query, commitQuery, commits.data, rows, current, recentShown]);
  const active = activeIndex(results, activeId);
  // the first result is held by id from when it shows, so a reorder before Enter does not swap it; one
  // the user did not pick that goes (new commit search results) gives way to the new first
  useLayoutEffect(() => {
    const first = results[0];
    if (first && (activeId === null || (!picked.current && active < 0))) setActiveId(first.id);
  }, [activeId, active, results]);

  // a fresh search each time it opens
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveId(null);
    picked.current = false;
    setRecent(readRecent());
  }, [open]);
  useEffect(() => {
    list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const run = (command: PaletteCommand) => {
    if (command.type === "shortcut") onShortcut(command.action);
    else if (command.type === "bulk") onBulk(command.action);
    else if (command.type === "group") onGroup?.(command.name);
    else runRepoCommand(command, queryClient);
  };

  /** Follow or run an item; with `how`, open its GitHub page or copy its link instead. */
  const choose = (item: PaletteItem | undefined, how: "go" | "github" | "copy" = "go") => {
    if (!item) return;
    if (how !== "go") {
      if (!item.url) {
        showToast("info", "This has no page on GitHub");
        return;
      }
      onClose();
      if (how === "github") window.open(item.url, "_blank", "noreferrer");
      else void copyText(item.url, "the link");
      return;
    }
    onClose();
    rememberRecent(item.id);
    if (item.command) run(item.command);
    else if (item.kind === "dialog") onDialog(item.id as PaletteDialog);
    else go(item);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        showCloseButton={false}
        className="top-[15%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-xl data-open:zoom-in-100"
      >
        <DialogTitle className="sr-only">Search</DialogTitle>
        <DialogDescription className="sr-only">
          Repositories, pull requests and issues on the board, and commands to run
        </DialogDescription>
        <div className="flex items-center gap-2 border-b px-3">
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveId(null);
              picked.current = false;
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") pick(stepActive(results, activeId, 1));
              else if (event.key === "ArrowUp") pick(stepActive(results, activeId, -1));
              else if (event.key === "Enter") {
                // the highlighted item went in a live update: highlight the first, and run nothing yet
                if (active < 0) setActiveId(results[0]?.id ?? null);
                else
                  choose(results[active], event.metaKey || event.ctrlKey ? "github" : event.shiftKey ? "copy" : "go");
              } else return;
              event.preventDefault();
            }}
            placeholder="Search repositories, pull requests, issues and commands; commits: to search history"
            aria-label="Search"
            aria-controls="palette-results"
            aria-activedescendant={results[active] ? `palette-${active}` : undefined}
            className="h-11 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
          <kbd className="rounded border px-1.5 text-[11px] text-muted-foreground">esc</kbd>
        </div>
        <div
          id="palette-results"
          ref={list}
          role="listbox"
          aria-label="Results"
          className="max-h-96 overflow-y-auto py-1"
        >
          {recentShown.length > 0 && (
            <div role="presentation" className="px-3 pt-1 pb-0.5 text-[11px] font-medium text-muted-foreground">
              Recent
            </div>
          )}
          {results.map((item, index) => {
            const Icon = iconOf(item);
            return (
              <div
                key={item.id}
                id={`palette-${index}`}
                data-index={index}
                role="option"
                aria-selected={index === active}
                tabIndex={-1}
                onMouseMove={() => pick(item.id)}
                onClick={() => choose(item)}
                onKeyDown={(event) => event.key === "Enter" && choose(item)}
                className={cn(
                  "flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm",
                  index === active && "bg-muted",
                  index === recentShown.length - 1 && "mb-1 border-b",
                )}
              >
                <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate">{item.title}</span>
                <span
                  className={cn(
                    "ml-auto truncate pl-2 text-xs text-muted-foreground",
                    item.kind === "commit" || item.command?.type === "open" ? "max-w-[50%]" : "shrink-0",
                  )}
                >
                  {item.kind === "repo" ? "" : item.detail}
                </span>
                {item.keys && (
                  <kbd className="shrink-0 rounded border px-1 text-[11px] text-muted-foreground">{item.keys}</kbd>
                )}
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
        <div className="flex gap-3 border-t px-3 py-1.5 text-[11px] text-muted-foreground">
          <span>{formatCombo("Enter")} open</span>
          <span>{formatCombo("mod+Enter")} on GitHub</span>
          <span>{formatCombo("shift+Enter")} copy link</span>
        </div>
      </DialogContent>
    </Dialog>
  );
}

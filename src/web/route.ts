/** All of the routing: pages addressed by the URL hash, so back and reload work. */

import { useSyncExternalStore } from "react";

export type Route =
  | { page: "pull"; slug: string; number: number; tab?: PullDetailTab }
  | { page: "issue"; slug: string; number: number }
  | { page: "run"; slug: string; runId: number; failure?: true | number }
  | ({ page: "repo"; key: string } & RepoParams);

/** PR tabs that can be opened directly from the board. */
export type PullDetailTab = "files" | "checks";

/** What the repo page shows, kept in its address so back, reload and shared links return to it. */
export interface RepoParams {
  /** The tab, by name; the page's first tab when missing. */
  tab?: string;
  /** The tag selected on the Release tab. */
  releaseTag?: string;
  /** The search of the commits, issues or pull requests tab. */
  q?: string;
  /** The commit opened in the commits tab. */
  commit?: string;
  /** The worktree, by path, whose history the commits tab reads, when not the main one. */
  worktree?: string;
  /** The branch the commits tab reads, when not the worktree's own. */
  ref?: string;
  /** "1" when the commits tab leaves out the commits the default branch has. */
  branchOnly?: string;
  /** The worktree, by path, whose branch the new pull request dialog is open for. */
  newPull?: string;
  /** The filter of the worktrees tab. */
  filter?: string;
  /** The order of the worktrees, issues or pull requests tab, when not their first one. */
  sort?: string;
  /** "1" when the worktrees tab leaves out the clean worktrees. */
  hideClean?: string;
  /** The state filter of the issues or pull requests tab, when not open. */
  state?: string;
  /** The label filter of the issues or pull requests tab. */
  label?: string;
  /** The assignee filter of the issues or pull requests tab. */
  assignee?: string;
  /** The author filter of the issues or pull requests tab. */
  author?: string;
  /** "1" when the issues or pull requests tab shows only issues without a label. */
  nolabel?: string;
  /** "1" when the issues or pull requests tab shows only issues without an assignee. */
  noassignee?: string;
  /** The period of the insights tab, when not its first choice. */
  period?: string;
  /** What the plot of the insights tab shows, when not commits. */
  metric?: string;
  /** "1" when the insights tab counts what bots did. */
  bots?: string;
  /** "1" when the insights tab counts lines in lock files and generated files. */
  generated?: string;
  /** The list open in the insights tab: what it counts. */
  list?: string;
  /** The moments that list is narrowed to, as "from-to" in ms. */
  at?: string;
  /** The hour of the week that list is narrowed to, as "weekday-hour" with Monday 0. */
  hour?: string;
  /** How long the merged pull requests of that list took, as an index of MERGE_STEPS. */
  step?: string;
  /** The person that list is narrowed to, by key. */
  who?: string;
  /** The file, or the folder ending in "/", that list is narrowed to. */
  path?: string;
  /** "1" when the search text of the issues or pull requests tab was sent to GitHub search. */
  gh?: string;
}

const REPO_PARAMS = [
  "tab",
  "releaseTag",
  "q",
  "commit",
  "worktree",
  "ref",
  "branchOnly",
  "newPull",
  "filter",
  "sort",
  "hideClean",
  "state",
  "label",
  "assignee",
  "author",
  "nolabel",
  "noassignee",
  "gh",
  "period",
  "metric",
  "bots",
  "generated",
  "list",
  "at",
  "hour",
  "step",
  "who",
  "path",
] as const;

/** The tabs of the board, each with its own address so back returns to it. */
export const TABS = [
  "attention",
  "local",
  "reviews",
  "pulls",
  "deps",
  "issues",
  "repos",
  "pins",
  "activity",
  "releases",
] as const;
export type Tab = (typeof TABS)[number];

/** The full names of the board views, shared by navigation and view landmarks. */
export const TAB_LABEL: Record<Tab, string> = {
  attention: "Needs attention",
  local: "Changes",
  reviews: "Reviews",
  pulls: "Pull requests",
  deps: "Dependency updates",
  issues: "Issues",
  repos: "Repositories",
  pins: "Pinned workflows",
  activity: "My activity",
  releases: "Release train",
};

/** Link to a tab of the board; the first tab is the bare board. */
export function tabHref(tab: Tab): string {
  return tab === "attention" ? "#/" : `#/${tab}`;
}

/** The tab a hash points at; anything that is not a tab shows the first one. */
export function parseTab(hash: string): Tab {
  const name = /^#\/(\w+)(?:\?.*)?$/.exec(hash)?.[1];
  return TABS.find((tab) => tab === name) ?? "attention";
}

/** The tabs of the board that search GitHub and can be narrowed to one repo in their address. */
export type SearchTab = "issues" | "pulls";

/**
 * Link to the Issues or Pull requests tab of the board, showing only those of the repo `slug`,
 * narrowed to the repo group `group` when one is given.
 */
export function searchHref(tab: SearchTab, slug: string, group?: string): string {
  return withQuery(`#/${tab}?${new URLSearchParams({ repo: slug })}`, { group });
}

let lastBoard = tabHref("attention");
/** The address each tab of the board had last, with its search and filters. */
const lastOfTab = new Map<Tab, string>();

/**
 * Remember the tab the board shows, for the "Board" links of other pages and the tab bar, together
 * with what its address adds, such as the filters of the Issues tab.
 */
export function rememberTab(tab: Tab): void {
  const hash = window.location.hash;
  lastBoard = hash && parseTab(hash) === tab ? hash : tabHref(tab);
  lastOfTab.set(tab, lastBoard);
}

/** Link back to the board, on the tab it showed last. */
export function boardHref(): string {
  return lastBoard;
}

/** The repo group an address of the board narrows it to, by name (#112). */
export function groupOf(hash: string): string | undefined {
  return hashQuery(hash).get("group") || undefined;
}

/** The address the group comes from: the board's own when it is shown, else the one it had last. */
function groupSource(hash: string): string {
  return parseRoute(hash) ? lastBoard : hash;
}

/** The repo group the board shows: the one in its address, or in the address it had last while a page is shown. */
export function currentGroup(): string | undefined {
  return typeof window === "undefined" ? undefined : groupOf(groupSource(window.location.hash));
}

/**
 * After the group `from` is renamed to `to`, or deleted when `to` is missing, point the board at the
 * new name (or at every repo): its address when it is shown, and the addresses remembered for it
 * while a page is open, so the board does not come back on a group that no longer exists.
 */
export function followGroup(from: string, to: string | undefined): void {
  const follow = (hash: string) => (groupOf(hash) === from ? withQuery(hash, { group: to }) : hash);
  lastBoard = follow(lastBoard);
  for (const [tab, hash] of lastOfTab) lastOfTab.set(tab, follow(hash));
  const hash = window.location.hash;
  if (!parseRoute(hash) && groupOf(hash) === from) navigate(follow(hash), true);
}

/**
 * Link to a tab of the board with the search and filters it had last, so moving between tabs keeps
 * them, in the repo group shown now.
 */
export function lastTabHref(tab: Tab): string {
  return withQuery(lastOfTab.get(tab) ?? tabHref(tab), { group: currentGroup() });
}

/**
 * Link to the board narrowed to the group `name`, or to every repo when there is none: the tab
 * shown, or the one shown last while a page is open, with its search and filters.
 */
export function groupHref(name: string | undefined): string {
  return withQuery(groupSource(window.location.hash) || "#/", { group: name });
}

/**
 * Link to the in-app page of a repo, by its row key (lower-cased slug, or the path of a local-only
 * clone), optionally on a tab, a search or a commit.
 */
export function repoHref(key: string, params: RepoParams = {}): string {
  const query = new URLSearchParams();
  for (const name of REPO_PARAMS) {
    const value = params[name];
    if (value) query.set(name, value);
  }
  // "?" and "#" in a folder name would end the key early
  const path = encodeURI(key).replaceAll("?", "%3F").replaceAll("#", "%23");
  return `#/repo/${path}${query.size > 0 ? `?${query}` : ""}`;
}

/** Key in `history.state` marking an entry added by `openOverlay`. */
const OVERLAY_KEY = "redpawOverlay";

/** An address without its query. */
function pathOf(hash: string): string {
  return (hash || "#/").split("?")[0] ?? "";
}

/**
 * Go to an in-app address. `replace` swaps the current history entry instead of adding one, for
 * changes such as typing in a search box that back should skip. `entryState` adds data to the entry.
 */
export function navigate(href: string, replace = false, entryState?: Record<string, unknown>): void {
  if (!replace) {
    if (!entryState) {
      window.location.hash = href;
      return;
    }
    window.history.pushState(entryState, "", href);
  } else {
    const state = window.history.state;
    // the entry stays a dialog's only while it stays on the page that dialog opened on
    const samePage = pathOf(href) === pathOf(window.location.hash);
    if (!samePage && state && typeof state === "object" && OVERLAY_KEY in state) {
      const { [OVERLAY_KEY]: _, ...rest } = state as Record<string, unknown>;
      window.history.replaceState({ ...rest, ...entryState }, "", href);
    } else window.history.replaceState(entryState ? { ...state, ...entryState } : state, "", href);
  }
  // the History API does not announce itself; the page listens for hash changes
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}

/**
 * Open a dialog whose state is in the address as a new history entry, so back closes it. The entry
 * is marked, so `closeOverlay` can tell it from one a reload or a shared link opened on.
 */
export function openOverlay(href: string): void {
  const state = window.history.state;
  window.history.pushState(
    {
      ...(state && typeof state === "object" ? state : {}),
      [DEPTH_KEY]: (depthOf(state) ?? 0) + 1,
      [OVERLAY_KEY]: true,
    },
    "",
    href,
  );
  // pushState does not announce itself; the page listens for hash changes
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}

/**
 * Close a dialog opened with `openOverlay` by going back, so the history keeps no stale entry. When
 * the dialog was not opened that way, `href` (the address without it) replaces the current entry.
 */
export function closeOverlay(href: string): void {
  const state = window.history.state;
  const opened = state && typeof state === "object" && (state as Record<string, unknown>)[OVERLAY_KEY] === true;
  if (!opened) {
    navigate(href, true);
    return;
  }
  // back lands later; until then a second close must not go back again
  const { [OVERLAY_KEY]: _, ...rest } = state as Record<string, unknown>;
  window.history.replaceState(rest, "");
  window.history.back();
}

/** Link to the in-app page of a pull request. */
export function pullHref(slug: string, number: number, tab?: PullDetailTab): string {
  return withQuery(`#/pull/${slug}/${number}`, { tab });
}

/** Link to the in-app page of an issue; one that is a pull request goes on to that page. */
export function issueHref(slug: string, number: number): string {
  return `#/issue/${slug}/${number}`;
}

/** Link to a workflow run, optionally opening a known failed job or the first failure. */
export function runHref(slug: string, runId: number, failure?: true | number): string {
  return withQuery(`#/run/${slug}/${runId}`, { failure: failure === true ? "first" : failure?.toString() });
}

/** The run a GitHub address belongs to (the page of a run or of one of its jobs), or null. */
export function runIdOf(url: string | null): number | null {
  const match = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/(\d+)(?:\/|$)/.exec(url ?? "");
  return match ? Number(match[1]) : null;
}

/** The page a hash points at, or null for the board. */
export function parseRoute(hash: string): Route | null {
  const repo = /^#\/repo\/([^?]+)(?:\?(.*))?$/.exec(hash);
  if (repo) {
    try {
      const route: Route = { page: "repo", key: decodeURIComponent(repo[1] as string) };
      const query = new URLSearchParams(repo[2] ?? "");
      for (const name of REPO_PARAMS) {
        const value = query.get(name);
        if (value) route[name] = value;
      }
      return route;
    } catch {
      return null; // a malformed escape
    }
  }
  const pull = /^#\/pull\/([\w.-]+\/[\w.-]+)\/(\d+)(?:\?.*)?$/.exec(hash);
  if (pull) {
    const slug = pull[1] as string;
    const tab = hashQuery(hash).get("tab");
    return { page: "pull", slug, number: Number(pull[2]), ...(tab === "files" || tab === "checks" ? { tab } : {}) };
  }
  const run = /^#\/run\/([\w.-]+\/[\w.-]+)\/(\d+)(?:\?.*)?$/.exec(hash);
  if (run) {
    const focus = hashQuery(hash).get("failure");
    const job = Number(focus);
    const failure = focus === "first" ? true : Number.isSafeInteger(job) && job > 0 ? job : undefined;
    return { page: "run", slug: run[1] as string, runId: Number(run[2]), ...(failure ? { failure } : {}) };
  }
  const match = /^#\/issue\/([\w.-]+\/[\w.-]+)\/(\d+)$/.exec(hash);
  if (!match) return null;
  return { page: "issue", slug: match[1] as string, number: Number(match[2]) };
}

/** The one-time code in a pairing link (`#/pair/<code>`), or null. */
export function pairCode(hash: string): string | null {
  return /^#\/pair\/([\w-]{1,100})$/.exec(hash)?.[1] ?? null;
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

function currentHash(): string {
  return window.location.hash;
}

/** The query of the address `hash`: what follows its "?". */
export function hashQuery(hash: string): URLSearchParams {
  const at = hash.indexOf("?");
  return new URLSearchParams(at < 0 ? "" : hash.slice(at + 1));
}

/** `hash` with each of `changes` set in its query; an empty or missing value takes the name out. */
export function withQuery(hash: string, changes: Record<string, string | undefined>): string {
  const at = hash.indexOf("?");
  const path = at < 0 ? hash || "#/" : hash.slice(0, at);
  const query = hashQuery(hash);
  for (const [name, value] of Object.entries(changes)) {
    if (value) query.set(name, value);
    else query.delete(name);
  }
  return query.size > 0 ? `${path}?${query}` : path;
}

/** Change names of the current address's query in place, so back skips the change (see `navigate`). */
export function setHashQuery(changes: Record<string, string | undefined>): void {
  const href = withQuery(window.location.hash, changes);
  if (href !== (window.location.hash || "#/")) navigate(href, true);
}

/**
 * The query of the current address, re-rendering when it changes. Board tabs keep their search,
 * filters and toggles there (set with `setHashQuery`), so back, reload and the "Board" link keep them.
 */
export function useHashQuery(): URLSearchParams {
  return hashQuery(useSyncExternalStore(subscribe, currentHash, () => ""));
}

/** Key in `history.state` for how many in-app pages an entry is from the first one of the tab. */
const DEPTH_KEY = "redpawDepth";

function depthOf(state: unknown): number | null {
  const value = state && typeof state === "object" ? (state as Record<string, unknown>)[DEPTH_KEY] : undefined;
  return typeof value === "number" ? value : null;
}

function setDepth(depth: number): void {
  const state = window.history.state;
  window.history.replaceState({ ...(state && typeof state === "object" ? state : {}), [DEPTH_KEY]: depth }, "");
}

/**
 * Number this app's history entries, so `back` can tell a previous page of the app from another
 * site or a new tab. The page the app opens on is 0, unless a reload keeps its number; each page
 * opened from there gets one more than the page it was opened from. Returns a function that stops.
 */
export function trackHistoryDepth(): () => void {
  let current = depthOf(window.history.state) ?? 0;
  setDepth(current);
  const onChange = () => {
    const known = depthOf(window.history.state);
    // back and forward land on an entry that has its number; a new page has none yet
    if (known !== null) current = known;
    else setDepth(++current);
  };
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

/** Whether going back stays in the app: the page before this one is a page of it. */
export function canGoBack(): boolean {
  return (depthOf(window.history.state) ?? 0) > 0;
}

/** The current route, re-rendering when the hash changes. */
export function useRoute(): Route | null {
  return parseRoute(useSyncExternalStore(subscribe, currentHash));
}

/** The repo group the board shows (see `currentGroup`), re-rendering when the hash changes. */
export function useGroup(): string | undefined {
  return groupOf(groupSource(useSyncExternalStore(subscribe, currentHash, () => "")));
}

/** The current board tab, re-rendering when the hash changes. */
export function useTab(): Tab {
  return parseTab(useSyncExternalStore(subscribe, currentHash));
}

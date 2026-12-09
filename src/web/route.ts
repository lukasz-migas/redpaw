/** All of the routing: pages addressed by the URL hash, so back and reload work. */

import { useSyncExternalStore } from "react";

export type Route =
  | { page: "pull"; slug: string; number: number }
  | { page: "issue"; slug: string; number: number }
  | { page: "run"; slug: string; runId: number }
  | ({ page: "repo"; key: string } & RepoParams);

/** What the repo page shows, kept in its address so back, reload and shared links return to it. */
export interface RepoParams {
  /** The tab, by name; the page's first tab when missing. */
  tab?: string;
  /** The search of the commits tab. */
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
}

const REPO_PARAMS = ["tab", "q", "commit", "worktree", "ref", "branchOnly", "newPull"] as const;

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

/** Link to the Issues or Pull requests tab of the board, showing only those of the repo `slug`. */
export function searchHref(tab: SearchTab, slug: string): string {
  return `#/${tab}?${new URLSearchParams({ repo: slug })}`;
}

/** The repo slug an address of the Issues or Pull requests tab asks for, or null for all repos. */
export function searchRepo(tab: SearchTab, hash: string): string | null {
  const query = new RegExp(`^#/${tab}\\?(.*)$`).exec(hash)?.[1];
  return query ? new URLSearchParams(query).get("repo") : null;
}

let lastBoard = tabHref("attention");

/**
 * Remember the tab the board shows, for the "Board" links of other pages, together with what its
 * address adds, such as the repo of the Issues tab.
 */
export function rememberTab(tab: Tab): void {
  const hash = window.location.hash;
  lastBoard = hash && parseTab(hash) === tab ? hash : tabHref(tab);
}

/** Link back to the board, on the tab it showed last. */
export function boardHref(): string {
  return lastBoard;
}

/** The repo slug the address of `tab` asks for, or null; re-renders when the hash changes. */
export function useSearchRepo(tab: SearchTab): string | null {
  return searchRepo(tab, useSyncExternalStore(subscribe, currentHash));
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

/**
 * Go to an in-app address. `replace` swaps the current history entry instead of adding one, for
 * changes such as typing in a search box that back should skip.
 */
export function navigate(href: string, replace = false): void {
  if (!replace) {
    window.location.hash = href;
    return;
  }
  window.history.replaceState(window.history.state, "", href);
  // replaceState does not announce itself; the page listens for hash changes
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}

/** Link to the in-app page of a pull request. */
export function pullHref(slug: string, number: number): string {
  return `#/pull/${slug}/${number}`;
}

/** Link to the in-app page of an issue; one that is a pull request goes on to that page. */
export function issueHref(slug: string, number: number): string {
  return `#/issue/${slug}/${number}`;
}

/** Link to the in-app page of a workflow run. */
export function runHref(slug: string, runId: number): string {
  return `#/run/${slug}/${runId}`;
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
  const match = /^#\/(pull|issue|run)\/([\w.-]+\/[\w.-]+)\/(\d+)$/.exec(hash);
  if (!match) return null;
  const slug = match[2] as string;
  const id = Number(match[3]);
  if (match[1] === "run") return { page: "run", slug, runId: id };
  return { page: match[1] as "pull" | "issue", slug, number: id };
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

/** The current board tab, re-rendering when the hash changes. */
export function useTab(): Tab {
  return parseTab(useSyncExternalStore(subscribe, currentHash));
}

/** All of the routing: pages addressed by the URL hash, so back and reload work. */

import { useSyncExternalStore } from "react";

export type Route =
  | { page: "pull"; slug: string; number: number }
  | { page: "run"; slug: string; runId: number }
  | { page: "repo"; key: string };

/** The tabs of the board, each with its own address so back returns to it. */
export const TABS = ["attention", "local", "reviews", "issues", "repos", "pins"] as const;
export type Tab = (typeof TABS)[number];

/** Link to a tab of the board; the first tab is the bare board. */
export function tabHref(tab: Tab): string {
  return tab === "attention" ? "#/" : `#/${tab}`;
}

/** The tab a hash points at; anything that is not a tab shows the first one. */
export function parseTab(hash: string): Tab {
  const name = /^#\/(\w+)$/.exec(hash)?.[1];
  return TABS.find((tab) => tab === name) ?? "attention";
}

let lastTab: Tab = "attention";

/** Remember the tab the board shows, for the "Board" links of other pages. */
export function rememberTab(tab: Tab): void {
  lastTab = tab;
}

/** Link back to the board, on the tab it showed last. */
export function boardHref(): string {
  return tabHref(lastTab);
}

/** Link to the in-app page of a repo, by its row key (lower-cased slug, or the path of a local-only clone). */
export function repoHref(key: string): string {
  return `#/repo/${encodeURI(key)}`;
}

/** Link to the in-app page of a pull request. */
export function pullHref(slug: string, number: number): string {
  return `#/pull/${slug}/${number}`;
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
  const repo = /^#\/repo\/(.+)$/.exec(hash);
  if (repo) {
    try {
      return { page: "repo", key: decodeURI(repo[1] as string) };
    } catch {
      return null; // a malformed escape
    }
  }
  const match = /^#\/(pull|run)\/([\w.-]+\/[\w.-]+)\/(\d+)$/.exec(hash);
  if (!match) return null;
  const slug = match[2] as string;
  const id = Number(match[3]);
  return match[1] === "pull" ? { page: "pull", slug, number: id } : { page: "run", slug, runId: id };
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

/** The current route, re-rendering when the hash changes. */
export function useRoute(): Route | null {
  return parseRoute(useSyncExternalStore(subscribe, currentHash));
}

/** The current board tab, re-rendering when the hash changes. */
export function useTab(): Tab {
  return parseTab(useSyncExternalStore(subscribe, currentHash));
}

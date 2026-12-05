/** All of the routing: pages addressed by the URL hash, so back and reload work. */

import { useSyncExternalStore } from "react";

export type Route =
  | { page: "pull"; slug: string; number: number }
  | { page: "run"; slug: string; runId: number };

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

/** The current route, re-rendering when the hash changes. */
export function useRoute(): Route | null {
  const hash = useSyncExternalStore(subscribe, () => window.location.hash);
  return parseRoute(hash);
}

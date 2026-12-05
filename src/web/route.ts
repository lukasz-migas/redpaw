/** The one piece of routing: a pull request page addressed by the URL hash, so back and reload work. */

import { useSyncExternalStore } from "react";

export interface PullRoute {
  slug: string;
  number: number;
}

/** Link to the in-app page of a pull request. */
export function pullHref(slug: string, number: number): string {
  return `#/pull/${slug}/${number}`;
}

/** The pull request a hash points at, or null for the board. */
export function parseRoute(hash: string): PullRoute | null {
  const match = /^#\/pull\/([\w.-]+\/[\w.-]+)\/(\d+)$/.exec(hash);
  return match ? { slug: match[1] as string, number: Number(match[2]) } : null;
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

/** The current route, re-rendering when the hash changes. */
export function useRoute(): PullRoute | null {
  const hash = useSyncExternalStore(subscribe, () => window.location.hash);
  return parseRoute(hash);
}

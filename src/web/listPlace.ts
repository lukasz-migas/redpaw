/**
 * The place the user had in a list when they opened a row of it: which list, what was in it, which
 * row and how far down. Going back to that list returns to the row, and a pull request page moves
 * to the next or previous one of the list without going back. Kept for the browser tab, so it
 * outlives a reload.
 */

import { type RefObject, useEffect } from "react";
import { navigate, parseRoute, pullHref } from "./route.ts";
import { focusRow } from "./rowNav.ts";

export interface ListPlace {
  /** The address of the page the list is on, with its search and filters. */
  address: string;
  /** Where each row leads, top to bottom: the pages of this app only. */
  rows: string[];
  /** The row to return to, by where it leads; null once the user is back on it. */
  current: string | null;
  /** How far down the page was scrolled. */
  scroll: number;
}

const PLACE_KEY = "redpaw-list-place";

function readPlace(): ListPlace | null {
  try {
    return JSON.parse(sessionStorage.getItem(PLACE_KEY) ?? "null") as ListPlace | null;
  } catch {
    return null;
  }
}

function savePlace(place: ListPlace): void {
  try {
    sessionStorage.setItem(PLACE_KEY, JSON.stringify(place));
  } catch {
    // not remembered; storage is blocked
  }
}

/** The address shown, as the board's own when it is empty. */
function addressNow(): string {
  return window.location.hash || "#/";
}

/** The links of the rows of a list that lead to a page of this app. */
function rowLinks(list: HTMLElement): HTMLAnchorElement[] {
  return [...list.querySelectorAll<HTMLAnchorElement>('a[data-row][href^="#/"]')];
}

const hrefOf = (link: HTMLElement) => link.getAttribute("href") ?? "";

/**
 * Which of the rows `present` to return to: the one the user left from, or when it has gone from
 * the list (a merged pull request) the nearest one after it, else before it. -1 when none is there.
 */
export function rowToReturnTo(place: Pick<ListPlace, "rows" | "current">, present: string[]): number {
  if (place.current === null) return -1;
  const left = place.rows.indexOf(place.current);
  const nearest = [place.current, ...place.rows.slice(left + 1), ...place.rows.slice(0, Math.max(left, 0)).reverse()];
  const href = nearest.find((row) => present.includes(row));
  return href === undefined ? -1 : present.indexOf(href);
}

/** Remember the place in `list` when a row of it is opened, and return to it when the list is shown again. */
export function useListPlace(list: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const element = list.current;
    if (!element) return;
    const onClick = (event: MouseEvent) => {
      // a click that opens another browser tab leaves this one where it is
      if (event.metaKey || event.ctrlKey || event.shiftKey || !(event.target instanceof Element)) return;
      const links = rowLinks(element);
      const row = links.find((link) => link.contains(event.target as Element));
      if (row)
        savePlace({ address: addressNow(), rows: links.map(hrefOf), current: hrefOf(row), scroll: window.scrollY });
    };
    element.addEventListener("click", onClick);
    // in the next frame, after the app has scrolled the new page to its top
    const frame = requestAnimationFrame(() => {
      const place = readPlace();
      if (!place || place.address !== addressNow()) return;
      const links = rowLinks(element);
      const row = links[rowToReturnTo(place, links.map(hrefOf))];
      if (!row) return;
      savePlace({ ...place, current: null });
      // someone already typing in the search box keeps the focus
      if (document.activeElement?.matches("input, textarea")) return;
      window.scrollTo(0, place.scroll);
      focusRow(row);
    });
    return () => {
      element.removeEventListener("click", onClick);
      cancelAnimationFrame(frame);
    };
  }, [list]);
}

/** The address of the list last opened from, when it is the tab `tab` of the page of the repo `key`. */
export function repoListAddress(key: string, tab: string): string | null {
  const address = readPlace()?.address;
  const route = address ? parseRoute(address) : null;
  return address && route?.page === "repo" && route.key === key && route.tab === tab ? address : null;
}

/**
 * The pull request `step` away from `current` in the list it was opened from, by where it leads, or
 * among `open` when it was not opened from a list that has it. Null at either end.
 */
export function pullBeside(rows: string[], open: string[], current: string, step: 1 | -1): string | null {
  const same = (href: string) => href.toLowerCase() === current.toLowerCase();
  const pulls = rows.filter((href) => href.startsWith("#/pull/"));
  const list = pulls.some(same) ? pulls : open;
  const at = list.findIndex(same);
  // one that is not open and was not opened from a list comes before all of them
  return list[at + step] ?? null;
}

/**
 * Go to the pull request before or after the one shown, false when there is none. `open` are the
 * open ones of its repo. It takes the place of the page shown, so back still leads to the list.
 */
export function goToPullBeside(shown: { slug: string; number: number }, open: number[], step: 1 | -1): boolean {
  const place = readPlace();
  const href = pullBeside(
    place?.rows ?? [],
    open.map((number) => pullHref(shown.slug, number)),
    pullHref(shown.slug, shown.number),
    step,
  );
  if (!href) return false;
  if (place?.rows.includes(href)) savePlace({ ...place, current: href });
  navigate(href, true);
  return true;
}

/** The pull request page that is to ask about merging as soon as it is shown. */
let askToMerge: string | null = null;

/** Have the page of a pull request about to open ask about merging it. Kept in memory, so a reload does not ask again. */
export function requestMerge(href: string): void {
  askToMerge = href;
}

/** Whether the page of this pull request was opened to merge it; true once. */
export function takeMergeRequest(slug: string, number: number): boolean {
  const asked = askToMerge === pullHref(slug, number);
  askToMerge = null;
  return asked;
}

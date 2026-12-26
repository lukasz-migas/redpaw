/**
 * The place the user had in a list when they opened a row of it: which list, what was in it, which
 * row and how far down. Going back to that list returns to the row, and a pull request page moves
 * to the next or previous one of the list without going back. The detail history entry keeps its
 * own list, and session storage keeps the row to restore when the list is shown again.
 */

import { type RefObject, useEffect } from "react";
import { navigate, parseRoute, pullHref } from "./route.ts";
import { focusRow } from "./rowNav.ts";

interface ListRow {
  href: string;
  id: string;
}

interface ListPlace {
  /** The address of the page the list is on, with its search and filters. */
  address: string;
  /** Where each row leads, top to bottom: the pages of this app only. */
  rows: ListRow[];
  /** The index of the row to return to. */
  current: number;
  /** How far down the page was scrolled. */
  scroll: number;
}

const PLACE_KEY = "redpaw-list-place";

function readPlace(): ListPlace | null {
  try {
    const place = JSON.parse(sessionStorage.getItem(PLACE_KEY) ?? "null") as ListPlace | null;
    return typeof place?.current === "number" ? place : null;
  } catch {
    return null;
  }
}

function savePlace(place: ListPlace | null): void {
  try {
    if (place) sessionStorage.setItem(PLACE_KEY, JSON.stringify(place));
    else sessionStorage.removeItem(PLACE_KEY);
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

function rowOf(link: HTMLAnchorElement): ListRow {
  const href = link.getAttribute("href") ?? "";
  return { href, id: link.dataset.listRow ?? href };
}

/** The list attached to this detail navigation, when the entry still shows its selected row. */
function detailPlace(): ListPlace | null {
  if (typeof window === "undefined") return null;
  const place = window.history.state?.[PLACE_KEY] as ListPlace | undefined;
  return place?.rows[place.current]?.href === addressNow() ? place : null;
}

/** Restore the pending list position when history returns to a detail entry. */
export function trackListPlace(): () => void {
  const restore = () => {
    const place = detailPlace();
    if (place) savePlace(place);
  };
  window.addEventListener("popstate", restore);
  return () => window.removeEventListener("popstate", restore);
}

/**
 * Which of the rows `present` to return to: the one the user left from, or when it has gone from
 * the list (a merged pull request) the nearest one after it, else before it. -1 when none is there.
 */
export function rowToReturnTo(place: Pick<ListPlace, "rows" | "current">, present: string[]): number {
  const { current, rows } = place;
  const nearest = [...rows.slice(current), ...rows.slice(0, current).reverse()];
  const row = nearest.find(({ id }) => present.includes(id));
  return row ? present.indexOf(row.id) : -1;
}

/** Remember the place in `list` when a row of it is opened, and return to it when the list is shown again. */
export function useListPlace(list: RefObject<HTMLElement | null>, ready = true): void {
  useEffect(() => {
    const element = list.current;
    if (!element || !ready) return;
    const onClick = (event: MouseEvent) => {
      // a click that opens another browser tab leaves this one where it is
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        !(event.target instanceof Element)
      )
        return;
      const links = rowLinks(element);
      const target = event.target;
      const current = links.findIndex((link) => link.contains(target));
      if (current < 0) return;
      const rows = links.map(rowOf);
      const href = rows[current]?.href;
      if (!href) return;
      const place = { address: addressNow(), rows, current, scroll: window.scrollY };
      event.preventDefault();
      savePlace(place);
      navigate(href, false, { [PLACE_KEY]: place });
    };
    element.addEventListener("click", onClick);
    // in the next frame, after the app has scrolled the new page to its top
    const frame = requestAnimationFrame(() => {
      const place = readPlace();
      if (!place || place.address !== addressNow()) return;
      const links = rowLinks(element);
      const present = links.map((link) => rowOf(link).id);
      const row = links[rowToReturnTo(place, present)];
      if (!row) return;
      savePlace(null);
      // someone already typing in the search box keeps the focus
      if (document.activeElement?.matches("input, textarea")) return;
      window.scrollTo(0, place.scroll);
      focusRow(row);
    });
    return () => {
      element.removeEventListener("click", onClick);
      cancelAnimationFrame(frame);
    };
  }, [list, ready]);
}

/** The source list of the current detail entry, if it is on tab `tab` of repo `key`. */
export function repoListAddress(key: string, tab: string): string | null {
  const address = detailPlace()?.address;
  const route = address ? parseRoute(address) : null;
  return address && route?.page === "repo" && route.key === key && route.tab === tab ? address : null;
}

/**
 * The index of the next distinct pull request from `current` in the given direction, or -1.
 * A pull request missing from the list has index -1 and comes before all its rows.
 */
export function pullBeside(rows: string[], current: number, step: 1 | -1): number {
  const shown = rows[current]?.toLowerCase();
  for (let index = current + step; index >= 0 && index < rows.length; index += step) {
    const href = rows[index];
    if (href?.startsWith("#/pull/") && href.toLowerCase() !== shown) return index;
  }
  return -1;
}

/**
 * Go to the pull request before or after the one shown, false when there is none. `open` are the
 * open ones of its repo. It takes the place of the page shown, so back still leads to the list.
 */
export function goToPullBeside(shown: { slug: string; number: number }, open: number[], step: 1 | -1): boolean {
  const place = detailPlace();
  const rows = place ? place.rows.map(({ href }) => href) : open.map((number) => pullHref(shown.slug, number));
  const at = place?.current ?? open.indexOf(shown.number);
  const current = pullBeside(rows, at, step);
  const href = rows[current];
  if (!href) return false;
  if (place) {
    const next = { ...place, current };
    savePlace(next);
    navigate(href, true, { [PLACE_KEY]: next });
  } else navigate(href, true);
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

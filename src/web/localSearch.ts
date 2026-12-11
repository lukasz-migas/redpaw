/**
 * Text typed into the issue and pull request browsers, answered from what the app already holds:
 * the open items the board polls and the pages of GitHub search already loaded. GitHub is asked
 * for the text only when it is sent there (Enter), since GitHub allows 30 searches a minute and
 * matches whole words only.
 */

import type { RepoRow } from "../shared/board.ts";
import type { FoundIssue, FoundPull, SearchFilters } from "../shared/types.ts";
import { type SearchKind, searchMatch } from "./searchCache.ts";

type Found = FoundIssue | FoundPull;

/** A word of the text that asks for one number: `#12`. */
const NUMBER_WORD = /^#(\d{1,9})$/;
/**
 * A GitHub search qualifier such as `is:draft` or `-label:bug`, which only GitHub can apply; a
 * word that only ends in a colon, as in "feat: ...", is text.
 */
const QUALIFIER = /^-?[a-z][\w-]*:\S/i;
/** A term of the text: a run of characters without spaces, but for those inside quotes. */
const TERM = /(?:[^\s"]|"[^"]*"?)+/g;

/** What typed text asks of the items the app holds. */
export interface LocalQuery {
  /** Parts each to be found, lower-cased: words, and quoted phrases without their quotes. */
  needles: string[];
  /** Numbers asked for with `#`. */
  numbers: number[];
  /** GitHub search qualifiers, which are left out here. */
  qualifiers: string[];
}

/** The parts of typed text, as `matchesText` looks for them. */
export function parseLocalQuery(text: string): LocalQuery {
  const query: LocalQuery = { needles: [], numbers: [], qualifiers: [] };
  for (const term of text.match(TERM) ?? []) {
    const number = NUMBER_WORD.exec(term)?.[1];
    const needle = term.replaceAll('"', "").trim().toLowerCase();
    if (number !== undefined) query.numbers.push(Number(number));
    else if (QUALIFIER.test(term)) query.qualifiers.push(term);
    else if (needle) query.needles.push(needle);
  }
  return query;
}

/**
 * Whether `item` holds every part of `query`, ignoring case: in its repo, title, author or (with
 * `labels`) a label, and with the number asked for. Qualifiers are not looked at.
 */
export function matchesText(item: Found, query: LocalQuery, labels = true): boolean {
  const fields = [item.slug, item.title, item.author ?? "", ...(labels ? item.labels.map((label) => label.name) : [])];
  const haystack = fields.join("\n").toLowerCase();
  return (
    query.numbers.every((number) => item.number === number) &&
    query.needles.every((needle) => haystack.includes(needle))
  );
}

/**
 * Whether the open items the board polls can stand in the list of `filters` (its text aside): a
 * search of open items, or of all, in the order of the last update. The board does not read the
 * labels and assignees of a pull request, so for those no label or assignee filter either.
 */
function boardFits(kind: SearchKind, filters: SearchFilters<string>): boolean {
  if (filters.state !== "open" && filters.state !== "all") return false;
  if ((filters.sort ?? "updated") !== "updated" && filters.sort !== "updated-asc") return false;
  if (kind === "issues") return true;
  return !(filters.label.trim() || filters.assignee.trim() || filters.noLabel || filters.noAssignee);
}

/** Whether the board's last poll read every open item of each of `slugs`, not only the newest. */
function boardReadAll(kind: SearchKind, slugs: string[], rows: RepoRow[]): boolean {
  const remotes = new Map(rows.flatMap((row) => (row.remote ? [[row.remote.slug.toLowerCase(), row.remote]] : [])));
  return slugs.every((slug) => {
    const remote = remotes.get(slug.toLowerCase());
    if (!remote || remote.error || remote.stale) return false;
    return kind === "pulls" ? remote.pulls.length >= remote.pullCount : remote.issues.length >= remote.issueCount;
  });
}

/** What the app holds that matches typed text. */
export interface LocalResults<Item> {
  items: Item[];
  /** GitHub can hold no other item that matches the text, the qualifiers aside. */
  complete: boolean;
  /** The qualifiers of the text, which only a search on GitHub applies. */
  qualifiers: string[];
}

/**
 * The items of the search `filters` (whose text is left out) that match `text`: those of the
 * pages loaded (`loaded.done` when they are all of the search), with the board's open items in
 * `board` that surely match the filters when they can stand in the list. The labels of the
 * board's pull requests are not known, so pull requests are matched without labels.
 */
export function localResults<Item extends Found>(
  kind: SearchKind,
  filters: SearchFilters<string>,
  text: string,
  loaded: { items: Item[]; done: boolean },
  board: Item[],
  rows: RepoRow[],
  viewer: string | null,
): LocalResults<Item> {
  const query = parseLocalQuery(text);
  const fits = boardFits(kind, filters);
  const byUrl = new Map(loaded.items.map((item) => [item.url, item]));
  // an item only GitHub can place (`@me` before the viewer is known) may be missing
  let unsure = false;
  if (fits) {
    const withoutText = { ...filters, text: "" };
    for (const item of board) {
      if (byUrl.has(item.url)) continue;
      const match = searchMatch(withoutText, item, viewer);
      if (match === true) byUrl.set(item.url, item);
      else if (match === null) unsure = true;
    }
  }
  const items = [...byUrl.values()].filter((item) => matchesText(item, query, kind === "issues"));
  // loaded pages are already in GitHub's order; the board's items join them in the same one
  if (fits) {
    const newest = filters.sort !== "updated-asc";
    items.sort((a, b) => (newest ? -1 : 1) * a.updatedAt.localeCompare(b.updatedAt));
  }
  const fromBoard = fits && !unsure && filters.state === "open" && boardReadAll(kind, filters.repos, rows);
  return { items, complete: loaded.done || fromBoard, qualifiers: query.qualifiers };
}

/**
 * The issue and pull request browsers after our own writes. GitHub search takes a while to see a
 * write, so the cached results are changed here at once and read again from GitHub only once its
 * index has had time to catch up. A list not shown keeps only its first page for that read, as
 * reading a search again reads every page it holds and GitHub allows 30 searches a minute.
 */

import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import type {
  FoundIssue,
  FoundPull,
  IssueDetail,
  PullDetail,
  SearchFilters,
  SearchPage,
  Snapshot,
} from "../shared/types.ts";

/** How long GitHub search is given to see a write before the browsers read it again. */
export const SEARCH_INDEX_DELAY_MS = 10_000;

export type SearchKind = "issues" | "pulls";
type Found = FoundIssue | FoundPull;
type Search = InfiniteData<SearchPage<Found>, number>;
/** What is known of an item after a write: always which one it is, the rest as far as known. */
export type FoundPatch = Partial<FoundPull> & { slug: string; number: number };

const KINDS: SearchKind[] = ["issues", "pulls"];
/** Text the server reads as an issue number rather than search for, as `ISSUE_NUMBER` in github.ts. */
const ISSUE_NUMBER = /^#?(\d{1,9})$/;
/** The read each query client has waiting, if any. */
const pending = new WeakMap<QueryClient, ReturnType<typeof setTimeout>>();

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Whether `item` is among the results of `filters`: false when surely not, null when only GitHub
 * can tell (free text other than a number, or `@me` before the viewer is known).
 */
export function searchMatch(filters: SearchFilters<string>, item: Found, viewer: string | null): boolean | null {
  if (!filters.repos.some((slug) => same(slug, item.slug))) return false;
  // the server reads that number of each repo, whatever the other filters say
  const number = ISSUE_NUMBER.exec(filters.text.trim())?.[1];
  if (number !== undefined) return item.number === Number(number);
  if (filters.state !== "all" && filters.state !== item.state) return false;
  // GitHub reads "a,b" as either label
  const labels = filters.label
    .replaceAll('"', "")
    .split(",")
    .map((label) => label.trim())
    .filter(Boolean);
  if (labels.length > 0 && !item.labels.some((known) => labels.some((label) => same(known.name, label)))) {
    return false;
  }
  let sure = filters.text.trim() === "";
  const people: [string, string[]][] = [
    [filters.assignee.trim(), item.assignees],
    [filters.author.trim(), item.author ? [item.author] : []],
  ];
  for (const [filter, logins] of people) {
    if (!filter) continue;
    const login = filter === "@me" ? viewer : filter;
    if (login === null) sure = false;
    else if (!logins.some((known) => same(known, login))) return false;
  }
  return sure ? true : null;
}

/**
 * `search` after a write to one item: moved to the top with what `patch` says, as GitHub sorts by
 * last update, or left out once it surely no longer matches. An item the search does not hold is
 * added only when `add` (it was just created, so `patch` is all of it) and it surely matches.
 */
export function placeItem(
  search: Search,
  filters: SearchFilters<string>,
  patch: FoundPatch,
  viewer: string | null,
  add = false,
): Search {
  const first = search.pages[0];
  if (!first) return search;
  const isIt = (item: Found) => item.number === patch.number && same(item.slug, patch.slug);
  const old = search.pages.flatMap((page) => page.items).find(isIt);
  if (!old && !add) return search;
  const item = { ...old, ...patch } as Found;
  const keep = old ? searchMatch(filters, item, viewer) !== false : searchMatch(filters, item, viewer) === true;
  if (!old && !keep) return search;
  const total = first.total + (keep ? 1 : 0) - (old ? 1 : 0);
  const pages = search.pages.map((page, index) => {
    const items = page.items.filter((found) => !isIt(found));
    return { ...page, total, items: index === 0 && keep ? [item, ...items] : items };
  });
  return { ...search, pages };
}

/** Login of the GitHub user, as the board last read it; null before that. */
export function viewerLogin(client: QueryClient): string | null {
  return client.getQueryData<Snapshot>(["snapshot"])?.viewer ?? null;
}

/**
 * Show a write to one issue or pull request in the browsers at once, and read them again from
 * GitHub once its search has caught up. `add` is for an item just created.
 */
export function updateSearches(client: QueryClient, kind: SearchKind, patch: FoundPatch, add = false): void {
  const viewer = viewerLogin(client);
  for (const [key, search] of client.getQueriesData<Search>({ queryKey: [`${kind}-search`] })) {
    if (!search) continue;
    const next = placeItem(search, key[1] as SearchFilters<string>, patch, viewer, add);
    if (next !== search) client.setQueryData(key, next);
  }
  searchesChanged(client);
}

/** Read the browsers again from GitHub once its search has caught up with a write; writes close together share one read. */
export function searchesChanged(client: QueryClient): void {
  clearTimeout(pending.get(client));
  pending.set(
    client,
    setTimeout(() => invalidateSearches(client), SEARCH_INDEX_DELAY_MS),
  );
}

/**
 * Read the issue and pull request browsers again now: a list shown reads at once with the pages
 * it has, so its place is kept; others on return to their tab. Those keep only their first page,
 * so their read is one search, and scrolling reads the rest again.
 */
export function invalidateSearches(client: QueryClient): void {
  clearTimeout(pending.get(client));
  pending.delete(client);
  for (const kind of KINDS) {
    const queryKey = [`${kind}-search`];
    for (const query of client.getQueryCache().findAll({ queryKey, type: "inactive" })) {
      const search = query.state.data as Search | undefined;
      if (search && search.pages.length > 1) {
        client.setQueryData(query.queryKey, {
          pages: search.pages.slice(0, 1),
          pageParams: search.pageParams.slice(0, 1),
        });
      }
    }
    void client.invalidateQueries({ queryKey });
  }
}

/** An issue as the issue browser lists it. */
export function foundIssue(issue: IssueDetail): FoundIssue {
  const { slug, number, title, url, updatedAt, author, assignees, labels } = issue;
  return {
    slug,
    number,
    title,
    url,
    updatedAt,
    author,
    assignees,
    labels,
    state: issue.state === "OPEN" ? "open" : "closed",
  };
}

/** What a pull request's page knows of it, as the pull request browser lists it; it has no labels or assignees. */
export function foundPull(pull: PullDetail): FoundPatch {
  const { slug, number, title, url, updatedAt, author, isDraft, mergeable } = pull;
  const state = pull.state === "OPEN" ? "open" : pull.state === "MERGED" ? "merged" : "closed";
  return {
    slug,
    number,
    title,
    url,
    updatedAt,
    author,
    isDraft,
    state,
    mergeable: state === "open" ? mergeable : undefined,
  };
}

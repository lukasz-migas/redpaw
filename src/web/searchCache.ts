/**
 * The issue and pull request browsers after our own writes. GitHub search takes a while to see a
 * write, so the cached results are changed here at once and read again from GitHub only once its
 * index has had time to catch up. A list not shown keeps only its first page for that read, as
 * reading a search again reads every page it holds and GitHub allows 30 searches a minute.
 */

import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import { remoteKey } from "../shared/board.ts";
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
export const ISSUE_NUMBER = /^#?(\d{1,9})$/;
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
  if (filters.noLabel && item.labels.length > 0) return false;
  if (filters.noAssignee && item.assignees.length > 0) return false;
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
 * `search` after a write to one item: with what `patch` says, or left out once it surely no longer
 * matches. A write makes it the most recently updated, so it moves to the top of a search sorted
 * that way (the default) and keeps its place in any other. An item the search does not hold is
 * added only when `add` (it was just created, so `patch` is all of it), it surely matches and
 * the search puts the newest first.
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
  const sort = filters.sort ?? "updated";
  const toTop = sort === "updated" || (!old && sort === "created");
  if (!old && !(add && toTop)) return search;
  const item = { ...old, ...patch } as Found;
  const keep = old ? searchMatch(filters, item, viewer) !== false : searchMatch(filters, item, viewer) === true;
  if (!old && !keep) return search;
  const total = first.total + (keep ? 1 : 0) - (old ? 1 : 0);
  const pages = search.pages.map((page, index) => {
    if (keep && !toTop) return { ...page, total, items: page.items.map((found) => (isIt(found) ? item : found)) };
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

/** Reflect a confirmed merge immediately while GitHub's search index and board catch up. */
export function mergedPull(client: QueryClient, slug: string, number: number): void {
  const updatedAt = new Date().toISOString();
  // A search started before the merge can otherwise replace the patched result when it finishes.
  void client.cancelQueries({
    queryKey: ["pulls-search"],
    predicate: (query) => (query.queryKey[1] as SearchFilters<string>).repos.some((repo) => same(repo, slug)),
  });
  const key = ["pull", slug.toLowerCase(), number];
  client.setQueryData<PullDetail>(key, (pull) =>
    pull ? { ...pull, state: "MERGED", updatedAt, can: { ...pull.can, close: false, reopen: false } } : undefined,
  );
  client.setQueryData<Snapshot>(["snapshot"], (snapshot) => {
    if (!snapshot) return snapshot;
    const repoKey = remoteKey(snapshot.remote, slug);
    const repo = snapshot.remote[repoKey];
    if (!repo?.pulls.some((pull) => pull.number === number)) return snapshot;
    return {
      ...snapshot,
      remote: {
        ...snapshot.remote,
        [repoKey]: {
          ...repo,
          pulls: repo.pulls.filter((pull) => pull.number !== number),
          pullCount: Math.max(0, repo.pullCount - 1),
        },
      },
    };
  });
  updateSearches(client, "pulls", { slug, number, state: "merged", mergeable: undefined, updatedAt });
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

/** Refresh searches that include a repo whose overview was explicitly refreshed. */
export function refreshRepoSearches(client: QueryClient, slugs: ReadonlySet<string>, kinds = KINDS): void {
  for (const kind of kinds) {
    void client.invalidateQueries({
      queryKey: [`${kind}-search`],
      predicate: ({ queryKey: [, filters] }) =>
        (filters as SearchFilters<string> | undefined)?.repos?.some((slug) => slugs.has(slug.toLowerCase())) ?? false,
    });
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
  const { slug, number, title, url, updatedAt, author, isDraft, mergeable, stack } = pull;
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
    stack:
      state === "open" && stack
        ? { position: stack.pulls.findIndex((other) => other.number === number) + 1, size: stack.pulls.length }
        : undefined,
  };
}

/** A write the issue browsers make to many issues at once (ADR 0024). */
export type BulkChange =
  | { action: "comment"; body: string }
  | { action: "close"; reason: "completed" | "not_planned"; body?: string }
  | { action: "reopen"; body?: string }
  | { action: "labels" | "assignees"; add: string[]; remove: string[] };

/**
 * What a bulk write made of one issue of a browser, to show at once. `known` gives the colours of
 * labels it adds.
 */
export function bulkPatch(issue: FoundIssue, change: BulkChange, known: FoundIssue["labels"]): FoundPatch {
  const base = { slug: issue.slug, number: issue.number, updatedAt: new Date().toISOString() };
  if (change.action === "comment") return base;
  if (change.action === "close") return { ...base, state: "closed" };
  if (change.action === "reopen") return { ...base, state: "open" };
  const removed = (name: string) => change.remove.some((other) => same(other, name));
  if (change.action === "assignees") {
    const kept = issue.assignees.filter((login) => !removed(login));
    const added = change.add.filter((login) => !kept.some((other) => same(other, login)));
    return { ...base, assignees: [...kept, ...added] };
  }
  const kept = issue.labels.filter((label) => !removed(label.name));
  const added = change.add
    .filter((name) => !kept.some((label) => same(label.name, name)))
    .map((name) => known.find((label) => same(label.name, name)) ?? { name, color: "ededed" });
  return { ...base, labels: [...kept, ...added] };
}

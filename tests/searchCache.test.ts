import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FoundIssue, IssueFilters, SearchPage } from "../src/shared/types.ts";
import {
  invalidateSearches,
  placeItem,
  SEARCH_INDEX_DELAY_MS,
  searchesChanged,
  searchMatch,
  updateSearches,
} from "../src/web/searchCache.ts";

const filters: IssueFilters = { repos: ["Org/App"], state: "open", text: "", label: "", assignee: "", author: "" };

function issue(number: number, extra: Partial<FoundIssue> = {}): FoundIssue {
  return {
    slug: "org/app",
    number,
    title: `Issue ${number}`,
    url: `https://github.com/org/app/issues/${number}`,
    updatedAt: "2026-01-01T00:00:00Z",
    author: "ann",
    assignees: [],
    labels: [],
    state: "open",
    ...extra,
  };
}

function search(...pages: FoundIssue[][]) {
  const total = pages.flat().length;
  return {
    pages: pages.map((items): SearchPage<FoundIssue> => ({ total, items, hasMore: false, incomplete: false })),
    pageParams: pages.map((_, index) => index + 1),
  };
}

type Pages = { pages: { total: number; items: { number: number; title: string }[] }[] };
const numbers = (data: Pages) => data.pages.map((page) => page.items.map((item) => item.number));

describe("searchMatch", () => {
  it("is sure only of what it can check here", () => {
    expect(searchMatch(filters, issue(1), "me")).toBe(true);
    expect(searchMatch({ ...filters, repos: ["Org/Other"] }, issue(1), "me")).toBe(false);
    expect(searchMatch(filters, issue(1, { state: "closed" }), "me")).toBe(false);
    expect(searchMatch({ ...filters, state: "all" }, issue(1, { state: "closed" }), "me")).toBe(true);
    const bug = issue(1, { labels: [{ name: "Bug", color: "f00" }] });
    expect(searchMatch({ ...filters, label: "bug" }, bug, "me")).toBe(true);
    expect(searchMatch({ ...filters, label: "docs" }, bug, "me")).toBe(false);
    expect(searchMatch({ ...filters, author: "@me" }, issue(1, { author: "me" }), "me")).toBe(true);
    expect(searchMatch({ ...filters, author: "@me" }, issue(1), "me")).toBe(false);
    expect(searchMatch({ ...filters, assignee: "@me" }, issue(1), null)).toBeNull();
    expect(searchMatch({ ...filters, text: "crash" }, issue(1), "me")).toBeNull();
  });

  it("matches a number search by number alone, as the server reads it whatever the other filters say", () => {
    const closed = issue(12, { state: "closed" });
    expect(searchMatch({ ...filters, text: "#12", label: "bug" }, closed, "me")).toBe(true);
    expect(searchMatch({ ...filters, text: "12" }, issue(13), "me")).toBe(false);
    expect(searchMatch({ ...filters, repos: ["Org/Other"], text: "12" }, closed, "me")).toBe(false);
  });

  it("reads a label list as either label, as GitHub does", () => {
    const bug = issue(1, { labels: [{ name: "bug", color: "f00" }] });
    expect(searchMatch({ ...filters, label: "docs, bug" }, bug, "me")).toBe(true);
    expect(searchMatch({ ...filters, label: '"docs,ci"' }, bug, "me")).toBe(false);
  });
});

describe("placeItem", () => {
  it("moves a written item to the top with what changed", () => {
    const placed = placeItem(
      search([issue(1), issue(2)], [issue(3)]),
      filters,
      { slug: "Org/App", number: 3, title: "New" },
      null,
    );
    expect(numbers(placed)).toEqual([[3, 1, 2], []]);
    expect(placed.pages[0]?.items[0]).toMatchObject({ title: "New", author: "ann" });
    expect(placed.pages[0]?.total).toBe(3);
  });

  it("leaves out an item that no longer matches, and counts it out", () => {
    const placed = placeItem(
      search([issue(1), issue(2)]),
      filters,
      { slug: "org/app", number: 2, state: "closed" },
      null,
    );
    expect(numbers(placed)).toEqual([[1]]);
    expect(placed.pages[0]?.total).toBe(1);
  });

  it("keeps an item only GitHub can tell about", () => {
    const text = { ...filters, text: "crash" };
    expect(numbers(placeItem(search([issue(1), issue(2)]), text, { slug: "org/app", number: 2 }, null))).toEqual([
      [2, 1],
    ]);
  });

  it("adds a new item only when asked and sure it matches", () => {
    const start = search([issue(1)]);
    expect(placeItem(start, filters, issue(9), null)).toBe(start);
    expect(numbers(placeItem(start, filters, issue(9), null, true))).toEqual([[9, 1]]);
    expect(placeItem(start, { ...filters, text: "crash" }, issue(9), null, true)).toBe(start);
    expect(placeItem(start, { ...filters, state: "closed" }, issue(9), null, true)).toBe(start);
  });
});

describe("search cache after writes", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows a write at once and reads GitHub again only after its index caught up", () => {
    vi.useFakeTimers();
    const client = new QueryClient();
    const key = ["issues-search", filters];
    client.setQueryData(key, search([issue(1)]));
    updateSearches(client, "issues", issue(9), true);
    expect(numbers(client.getQueryData(key) as Pages)).toEqual([[9, 1]]);
    expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    searchesChanged(client); // a second write puts the read off again
    vi.advanceTimersByTime(SEARCH_INDEX_DELAY_MS - 1);
    expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    vi.advanceTimersByTime(1);
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it("keeps a waiting read for each query client", () => {
    vi.useFakeTimers();
    const clients = [new QueryClient(), new QueryClient()];
    for (const client of clients) {
      client.setQueryData(["issues-search", filters], search([issue(1)]));
      searchesChanged(client);
    }
    vi.advanceTimersByTime(SEARCH_INDEX_DELAY_MS);
    expect(clients.map((client) => client.getQueryState(["issues-search", filters])?.isInvalidated)).toEqual([
      true,
      true,
    ]);
  });

  it("keeps the pages of a search on screen, so its place is kept", () => {
    const client = new QueryClient();
    const key = ["issues-search", filters];
    const data = search([issue(1)], [issue(2)]);
    client.setQueryData(key, data);
    const observer = new QueryObserver(client, {
      queryKey: key,
      queryFn: () => data,
      staleTime: Number.POSITIVE_INFINITY,
    });
    const stop = observer.subscribe(() => undefined);
    invalidateSearches(client);
    expect((client.getQueryData(key) as Pages).pages.length).toBe(2);
    stop();
  });

  it("keeps only the first page of each search it reads again", () => {
    const client = new QueryClient();
    for (const key of ["issues-search", "pulls-search", "deps"])
      client.setQueryData([key, filters], search([issue(1)], [issue(2)]));
    invalidateSearches(client);
    const state = (key: string) => client.getQueryState([key, filters]);
    const pages = (key: string) => (state(key)?.data as Pages).pages.length;
    expect([
      state("issues-search")?.isInvalidated,
      state("pulls-search")?.isInvalidated,
      state("deps")?.isInvalidated,
    ]).toEqual([true, true, false]);
    expect([pages("issues-search"), pages("pulls-search"), pages("deps")]).toEqual([1, 1, 2]);
  });
});

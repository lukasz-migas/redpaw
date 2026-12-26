import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  goToPullBeside,
  type ListPlace,
  pullBeside,
  repoListAddress,
  requestMerge,
  rowToReturnTo,
  takeMergeRequest,
} from "../src/web/listPlace.ts";

const [one, two, three] = ["#/pull/org/app/1", "#/pull/org/app/2", "#/pull/org/lib/3"] as const;

describe("the row to return to", () => {
  const rows = [one, two, three];

  it("is the one the user left from", () => {
    expect(rowToReturnTo({ rows, current: two }, rows)).toBe(1);
  });

  it("is the nearest one left when that one has gone, the one after it first", () => {
    expect(rowToReturnTo({ rows, current: two }, [one, three])).toBe(1);
    expect(rowToReturnTo({ rows, current: three }, [one, two])).toBe(1);
    expect(rowToReturnTo({ rows, current: two }, ["#/pull/org/new/9"])).toBe(-1);
  });

  it("is none once the user is back in the list", () => {
    expect(rowToReturnTo({ rows, current: null }, rows)).toBe(-1);
  });
});

describe("the pull request beside the one shown", () => {
  it("follows the list it was opened from, across repos and past other rows", () => {
    const rows = [one, "#/issue/org/app/8", two, three];
    expect(pullBeside(rows, [], one, 1)).toBe(two);
    expect(pullBeside(rows, [], two, 1)).toBe(three);
    expect(pullBeside(rows, [], two, -1)).toBe(one);
    expect(pullBeside(rows, [], "#/pull/Org/App/2", 1)).toBe(three);
  });

  it("stops at both ends", () => {
    expect(pullBeside([one, two], [], two, 1)).toBeNull();
    expect(pullBeside([one, two], [], one, -1)).toBeNull();
  });

  it("goes through the open ones of the repo when no list has it", () => {
    expect(pullBeside([three], [two, one], two, 1)).toBe(one);
    // a closed one opened by its address comes before all of them
    expect(pullBeside([], [two, one], "#/pull/org/app/7", 1)).toBe(two);
    expect(pullBeside([], [two, one], "#/pull/org/app/7", -1)).toBeNull();
    expect(pullBeside([], [], one, 1)).toBeNull();
  });
});

describe("the place kept while a page is open", () => {
  const stored = new Map<string, string>();
  const keep = (place: ListPlace) => stored.set("redpaw-list-place", JSON.stringify(place));
  const kept = () => JSON.parse(stored.get("redpaw-list-place") ?? "null") as ListPlace | null;
  const location = { hash: "" };
  const replaceState = vi.fn((_state: unknown, _title: string, href: string) => {
    location.hash = href;
  });

  beforeEach(() => {
    stored.clear();
    replaceState.mockClear();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
    });
    vi.stubGlobal("window", { location, history: { state: null, replaceState }, dispatchEvent: () => true });
    vi.stubGlobal("HashChangeEvent", class {});
  });
  afterEach(() => vi.unstubAllGlobals());

  it("moves with the pull request shown, in the same history entry", () => {
    location.hash = one;
    keep({ address: "#/reviews", rows: [one, two], current: one, scroll: 40 });
    expect(goToPullBeside({ slug: "org/app", number: 1 }, [], 1)).toBe(true);
    expect(location.hash).toBe(two);
    expect(replaceState).toHaveBeenCalledOnce();
    expect(kept()).toEqual({ address: "#/reviews", rows: [one, two], current: two, scroll: 40 });
    expect(goToPullBeside({ slug: "org/app", number: 2 }, [], 1)).toBe(false);
    expect(location.hash).toBe(two);
  });

  it("gives the address of a repo's list with its filters, for that repo and tab only", () => {
    const address = "#/repo/org/app?tab=pulls&state=merged&author=%40me";
    expect(repoListAddress("org/app", "pulls")).toBeNull();
    keep({ address, rows: [one], current: one, scroll: 0 });
    expect(repoListAddress("org/app", "pulls")).toBe(address);
    expect(repoListAddress("org/lib", "pulls")).toBeNull();
    expect(repoListAddress("org/app", "issues")).toBeNull();
  });

  it("does without storage", () => {
    vi.stubGlobal("sessionStorage", undefined);
    location.hash = one;
    expect(repoListAddress("org/app", "pulls")).toBeNull();
    expect(goToPullBeside({ slug: "org/app", number: 1 }, [1, 2], 1)).toBe(true);
    expect(location.hash).toBe(two);
  });
});

describe("opening a pull request to merge it", () => {
  it("asks once, and only for that pull request", () => {
    requestMerge(one);
    expect(takeMergeRequest("org/app", 1)).toBe(true);
    expect(takeMergeRequest("org/app", 1)).toBe(false);
    requestMerge(one);
    expect(takeMergeRequest("org/app", 2)).toBe(false);
    expect(takeMergeRequest("org/app", 1)).toBe(false);
  });
});

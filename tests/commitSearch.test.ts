import { describe, expect, it } from "vitest";
import { isEmptyQuery, parseCommitQuery, searchDate } from "../src/shared/commitSearch.ts";

describe("searchDate", () => {
  it("accepts dates, today, yesterday and short spans, and nothing else", () => {
    expect(searchDate("2026-11-01")).toBe("2026-11-01");
    expect(searchDate("today")).toBe("midnight");
    expect(searchDate("yesterday")).toBe("yesterday midnight");
    expect(searchDate("3d")).toBe("3 days ago");
    expect(searchDate("2w")).toBe("2 weeks ago");
    expect(searchDate("6m")).toBe("6 months ago");
    expect(searchDate("1y")).toBe("1 years ago");
    expect(searchDate("last tuesday")).toBeNull();
    expect(searchDate("--all")).toBeNull();
  });
});

describe("parseCommitQuery", () => {
  it("splits words from prefixes, with quoted values", () => {
    expect(
      parseCommitQuery('fix parser author:"Ann Lee" path:./src/a.ts path:docs code:TODO since:2w until:2026-12-01'),
    ).toEqual({
      text: "fix parser",
      author: "Ann Lee",
      paths: ["src/a.ts", "docs"],
      code: "TODO",
      since: "2 weeks ago",
      until: "2026-12-01",
      sha: null,
      problems: [],
    });
  });

  it("keeps unknown prefixes and quoted phrases as text, and reports bad dates", () => {
    const query = parseCommitQuery('fix:parser "two words" since:soon');
    expect(query.text).toBe("fix:parser two words");
    expect(query.since).toBeNull();
    expect(query.problems).toEqual(["since:soon is not a date (use 2026-11-01, 3d, 2w, 6m or 1y)"]);
  });

  it("reads a lone hex word as a sha, but not next to other filters", () => {
    expect(parseCommitQuery("  ABCDEF1 ").sha).toBe("abcdef1");
    expect(parseCommitQuery("abcdef1 author:ann")).toMatchObject({ sha: null, text: "abcdef1" });
    expect(parseCommitQuery("abc12").sha).toBeNull();
  });

  it("knows an empty query", () => {
    expect(isEmptyQuery(parseCommitQuery(""))).toBe(true);
    expect(isEmptyQuery(parseCommitQuery("author:"))).toBe(true);
    expect(isEmptyQuery(parseCommitQuery("path:src"))).toBe(false);
  });
});

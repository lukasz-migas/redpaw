import { describe, expect, it } from "vitest";
import type { RepoRow } from "../src/shared/board.ts";
import type { FoundIssue, FoundPull, IssueFilters, PullFilters } from "../src/shared/types.ts";
import { localResults, matchesText, parseLocalQuery } from "../src/web/localSearch.ts";

function issue(slug: string, number: number, extra: Partial<FoundIssue> = {}): FoundIssue {
  return {
    slug,
    number,
    title: `Issue ${number}`,
    url: `https://github.com/${slug}/issues/${number}`,
    updatedAt: `2026-01-${String(number).padStart(2, "0")}T00:00:00Z`,
    author: "ann",
    assignees: [],
    labels: [],
    state: "open",
    ...extra,
  };
}

function pull(slug: string, number: number, extra: Partial<FoundPull> = {}): FoundPull {
  return { ...issue(slug, number), isDraft: false, url: `https://github.com/${slug}/pull/${number}`, ...extra };
}

/** A board row of `slug` whose poll read `read` of its `count` open issues and pull requests. */
function row(slug: string, read: number, count: number): RepoRow {
  const [owner, name] = slug.split("/");
  const items = Array.from({ length: read }, () => ({}));
  return {
    key: slug.toLowerCase(),
    owner,
    name,
    local: null,
    remote: { slug, pulls: items, pullCount: count, issues: items, issueCount: count },
  } as unknown as RepoRow;
}

const issues: IssueFilters = {
  repos: ["org/napari-plot", "org/app"],
  state: "open",
  text: "",
  label: "",
  assignee: "",
  author: "",
};
const pulls: PullFilters = { ...issues };

describe("matchesText", () => {
  const item = issue("org/napari-plot", 12, { title: "Fix axis ticks", labels: [{ name: "bug", color: "" }] });
  const matches = (text: string, labels = true) => matchesText(item, parseLocalQuery(text), labels);

  it("finds any part of the repo, title, author or a label, ignoring case", () => {
    for (const text of ["napari-plot", "-plot", "PLO", "axis tick", "an", "bug", "org/nap", '"axis tick"', "feat:"]) {
      expect(matches(text), text).toBe(text !== "feat:");
    }
    expect(matches("axis crash")).toBe(false);
    expect(matches('"ticks axis"')).toBe(false);
  });

  it("leaves labels out when asked, as the board does not read those of a pull request", () => {
    expect(matches("bug", false)).toBe(false);
  });

  it("asks for exactly that number with #", () => {
    expect(matches("#12")).toBe(true);
    expect(matches("#1")).toBe(false);
    expect(matchesText(issue("org/app", 120), parseLocalQuery("#12"))).toBe(false);
  });

  it("leaves GitHub search qualifiers to GitHub", () => {
    expect(parseLocalQuery('axis is:draft -label:"wip" "two words"')).toEqual({
      needles: ["axis", "two words"],
      numbers: [],
      qualifiers: ["is:draft", '-label:"wip"'],
    });
    expect(matches("axis is:draft")).toBe(true);
  });
});

describe("localResults", () => {
  const rows = [row("org/napari-plot", 2, 2), row("org/app", 1, 1)];
  const board = [issue("org/napari-plot", 3), issue("org/napari-plot", 1), issue("org/app", 2)];

  it("joins the board's open items to the pages loaded, newest first, and is complete when the board read them all", () => {
    const loaded = { items: [issue("org/app", 2, { title: "Fresher title" })], done: false };
    const found = localResults("issues", issues, "issue", loaded, board, rows, null);
    expect(found.items.map((one) => one.number)).toEqual([3, 1]);
    expect(localResults("issues", issues, "org", loaded, board, rows, null)).toMatchObject({ complete: true });
    expect(localResults("issues", issues, "fresher", loaded, board, rows, null).items).toEqual(loaded.items);
  });

  it("is not complete when the board read only the newest items of a repo", () => {
    const capped = [row("org/napari-plot", 2, 40), row("org/app", 1, 1)];
    const found = localResults("issues", issues, "plot", { items: [], done: false }, board, capped, null);
    expect(found).toMatchObject({ complete: false });
    expect(found.items).toHaveLength(2);
  });

  it("is complete once every page of GitHub's search is loaded", () => {
    const found = localResults(
      "issues",
      { ...issues, state: "closed" },
      "x",
      { items: [], done: true },
      board,
      [],
      null,
    );
    expect(found).toMatchObject({ items: [], complete: true });
  });

  it("leaves the board out where it cannot tell: closed items, other orders, labels of pull requests", () => {
    const loaded = { items: [], done: false };
    const open = board.map((one) => pull(one.slug, one.number));
    expect(localResults("issues", { ...issues, state: "closed" }, "plot", loaded, board, rows, null).items).toEqual([]);
    expect(localResults("issues", { ...issues, sort: "comments" }, "plot", loaded, board, rows, null).items).toEqual(
      [],
    );
    expect(localResults("pulls", { ...pulls, label: "bug" }, "plot", loaded, open, rows, null)).toMatchObject({
      items: [],
      complete: false,
    });
    expect(localResults("pulls", pulls, "plot", loaded, open, rows, null)).toMatchObject({ complete: true });
  });

  it("keeps board items of other repos or filters out, and is not complete for all states", () => {
    const one = { ...issues, repos: ["org/app"] };
    expect(localResults("issues", one, "issue", { items: [], done: false }, board, rows, null).items).toHaveLength(1);
    const all = localResults(
      "issues",
      { ...issues, state: "all" },
      "plot",
      { items: [], done: false },
      board,
      rows,
      null,
    );
    expect(all).toMatchObject({ complete: false });
    expect(all.items).toHaveLength(2);
  });

  it("is not complete when the board's data is old or an item's filters only GitHub can tell", () => {
    const empty = { items: [], done: false };
    const stale = [{ ...rows[0], remote: { ...rows[0]?.remote, stale: "offline" } } as RepoRow, rows[1] as RepoRow];
    expect(localResults("issues", issues, "plot", empty, board, stale, null)).toMatchObject({ complete: false });
    const mine = { ...issues, assignee: "@me" };
    expect(localResults("issues", mine, "plot", empty, board, rows, null)).toMatchObject({
      items: [],
      complete: false,
    });
  });

  it("matches pull requests without labels, which the board does not read", () => {
    const labelled = [pull("org/app", 2, { labels: [{ name: "bug", color: "" }] })];
    expect(localResults("pulls", pulls, "bug", { items: labelled, done: false }, [], rows, null)).toMatchObject({
      items: [],
      complete: true,
    });
  });

  it("hands back the qualifiers that only a search on GitHub applies", () => {
    const found = localResults("issues", issues, "plot is:open", { items: [], done: false }, board, rows, null);
    expect(found).toMatchObject({ qualifiers: ["is:open"] });
    expect(found.items).toHaveLength(2);
  });
});

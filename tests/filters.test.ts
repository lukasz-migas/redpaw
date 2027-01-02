import { describe, expect, it } from "vitest";
import type { Attention, RepoRow } from "../src/shared/board.ts";
import {
  type InboxReason,
  ISSUE_STATES,
  type IssueSummary,
  type PinState,
  PULL_STATES,
  type RunSummary,
} from "../src/shared/types.ts";
import {
  queryOfScope,
  reposNotShown,
  scopeIssues,
  scopeOfQuery,
  searchFieldsOfQuery,
  searchFieldsProblem,
  searchFilters,
} from "../src/web/components/BoardTabs.tsx";
import { filterPins } from "../src/web/components/PinsTab.tsx";
import { activeFilters, clearAll } from "../src/web/components/SearchFilterBar.tsx";
import { matchOptions } from "../src/web/components/SuggestBox.tsx";
import { withQuery } from "../src/web/route.ts";

function pinState(slug: string, workflowName: string, run?: Pick<RunSummary, "status" | "conclusion">): PinState {
  const runs = run ? [{ id: 1, ...run } as RunSummary] : [];
  return { pin: { id: `${slug}#1#main`, slug, workflowId: 1, workflowName, branch: "main" }, runs };
}

describe("filterPins", () => {
  const pins = [
    pinState("Org/App", "CI", { status: "completed", conclusion: "failure" }),
    pinState("Org/Lib", "Release", { status: "in_progress", conclusion: null }),
    pinState("Other/Tool", "CI", { status: "completed", conclusion: "success" }),
    pinState("Other/Docs", "Pages"),
  ];
  const slugs = (shown: PinState[]) => shown.map((state) => state.pin.slug);

  it("filters by the state of the latest run, a pin without runs counting as other", () => {
    expect(slugs(filterPins(pins, "all", ""))).toEqual(["Org/App", "Org/Lib", "Other/Tool", "Other/Docs"]);
    expect(slugs(filterPins(pins, "bad", ""))).toEqual(["Org/App"]);
    expect(slugs(filterPins(pins, "busy", ""))).toEqual(["Org/Lib"]);
    expect(slugs(filterPins(pins, "off", ""))).toEqual(["Other/Docs"]);
  });

  it("searches the repo, workflow and branch, ignoring case, together with the state", () => {
    expect(slugs(filterPins(pins, "all", " org/"))).toEqual(["Org/App", "Org/Lib"]);
    expect(slugs(filterPins(pins, "all", "ci"))).toEqual(["Org/App", "Other/Tool"]);
    expect(slugs(filterPins(pins, "ok", "ci"))).toEqual(["Other/Tool"]);
  });
});

describe("searchFilters", () => {
  const row = (owner: string, name: string, onGitHub = true) =>
    ({
      key: `${owner}/${name}`.toLowerCase(),
      owner,
      name,
      local: null,
      remote: onGitHub ? { slug: `${owner}/${name}` } : null,
    }) as RepoRow;
  const rows = [row("Org", "App"), row("Org", "Lib"), row("me", "local-only", false)];
  const fields = { state: "open", text: "crash", label: "", assignee: "@me", author: "" } as const;
  const slugsOf = (board: RepoRow[]) => board.flatMap((one) => (one.remote ? [one.remote.slug] : []));

  it("searches every repo of the board on GitHub when no repo is chosen", () => {
    expect(searchFilters(fields, null, rows)).toEqual({
      repos: ["Org/App", "Org/Lib"],
      state: "open",
      text: "crash",
      label: "",
      assignee: "@me",
      author: "",
    });
  });

  it("searches the chosen repo, ignoring case, and every repo when it is not on the board", () => {
    expect(searchFilters(fields, "org/lib", rows).repos).toEqual(["Org/Lib"]);
    expect(searchFilters(fields, "gone/away", rows).repos).toEqual(["Org/App", "Org/Lib"]);
  });

  it("keeps to a repo renamed on GitHub when the address has either name", () => {
    const board = [{ ...row("Old", "App"), remote: { slug: "New/App" } } as RepoRow, row("Org", "Lib")];
    for (const name of ["Old/App", "new/app"]) expect(searchFilters(fields, name, board).repos).toEqual(["New/App"]);
    expect(reposNotShown(["Old/App", "New/App", "Gone/Away"], board)).toEqual(["Gone/Away"]);
  });

  it("searches every item of the repos the text names in full, as GitHub search does not match repo names", () => {
    const board = [...rows, row("Org", "napari-plot"), row("Other", "napari-plot")];
    expect(searchFilters({ ...fields, text: " NAPARI-plot " }, null, board)).toMatchObject({
      repos: ["Org/napari-plot", "Other/napari-plot"],
      text: "",
    });
    expect(searchFilters({ ...fields, text: "org/napari-plot" }, null, board).repos).toEqual(["Org/napari-plot"]);
  });

  it("hands GitHub any other text: part of a name, a negation, a number, quotes, or text on a chosen repo", () => {
    const board = [...rows, row("Org", "napari-plot"), row("Org", "pytest-tools")];
    for (const text of ["test", "-plot", "plot", "org", "org/nap", "12", '"napari-plot"']) {
      expect(searchFilters({ ...fields, text }, null, board)).toMatchObject({ text, repos: slugsOf(board) });
    }
    expect(searchFilters({ ...fields, text: "napari-plot" }, "org/lib", board)).toMatchObject({
      text: "napari-plot",
      repos: ["Org/Lib"],
    });
  });

  it("lists the repos of a saved filter that left the board, so they can be unticked", () => {
    const chosen = ["org/app", "Gone/Away", "me/local-only"];
    expect(reposNotShown(chosen, rows)).toEqual(["Gone/Away", "me/local-only"]);
  });
});

describe("filters in the address", () => {
  it("reads the search fields of a browser, falling back to its first state", () => {
    const query = new URLSearchParams("state=closed&q=crash&label=bug&assignee=%40me&author=ann&repo=Org/app");
    expect(searchFieldsOfQuery(query, ISSUE_STATES)).toEqual({
      state: "closed",
      text: "crash",
      label: "bug",
      assignee: "@me",
      author: "ann",
      noLabel: false,
      noAssignee: false,
      sort: "updated",
    });
    expect(searchFieldsOfQuery(new URLSearchParams("state=merged&sort=random"), ISSUE_STATES)).toEqual({
      state: "open",
      text: "",
      label: "",
      assignee: "",
      author: "",
      noLabel: false,
      noAssignee: false,
      sort: "updated",
    });
    const triage = searchFieldsOfQuery(new URLSearchParams("nolabel=1&noassignee=1"), ISSUE_STATES);
    expect([triage.noLabel, triage.noAssignee]).toEqual([true, true]);
    const both = searchFieldsOfQuery(
      new URLSearchParams("nolabel=1&label=bug&noassignee=1&assignee=ann"),
      ISSUE_STATES,
    );
    expect([both.noLabel, both.noAssignee, both.label, both.assignee]).toEqual([false, false, "bug", "ann"]);
    expect(searchFieldsOfQuery(new URLSearchParams("sort=created-asc"), ISSUE_STATES).sort).toBe("created-asc");
    expect(searchFieldsOfQuery(new URLSearchParams("state=merged"), PULL_STATES).state).toBe("merged");
  });

  it("round-trips the attention scope, leaving out unknown reasons", () => {
    const scope = { repos: ["Org/a", "Org/b"], reasons: ["assigned", "mentioned"] as InboxReason[], unseen: true };
    const href = withQuery("#/", queryOfScope(scope));
    expect(scopeOfQuery(new URL(href.slice(1), "http://x").searchParams)).toEqual(scope);
    expect(withQuery(href, queryOfScope({ repos: [], reasons: [], unseen: false }))).toBe("#/");
    expect(scopeOfQuery(new URLSearchParams("reasons=assigned,toString,bogus")).reasons).toEqual(["assigned"]);
  });
});

describe("searchFieldsProblem", () => {
  const fields = { state: "open", text: "", label: "", assignee: "", author: "" } as const;

  it("lets a search go when every filter is complete", () => {
    expect(searchFieldsProblem({ ...fields, text: "crash no:milestone", assignee: "@me", author: "octo-cat" })).toBe(
      null,
    );
  });

  it("holds the search on a half-typed person or a repo qualifier in the text", () => {
    expect(searchFieldsProblem({ ...fields, assignee: "@" })).toMatch(/Assignee/);
    expect(searchFieldsProblem({ ...fields, author: "@m" })).toMatch(/Author/);
    expect(searchFieldsProblem({ ...fields, text: "crash repo:someone/secret" })).toMatch(/repository filter/);
  });
});

describe("scopeIssues", () => {
  const row = { key: "org/app", owner: "Org", name: "App", local: null, remote: null } as RepoRow;
  const issue = (number: number, author: string | null, assignees: string[]) => ({
    row,
    issue: { number, author, assignees, labels: [] } as unknown as IssueSummary,
  });
  const issues = [issue(1, "Me", []), issue(2, "other", ["me"]), issue(3, "other", []), issue(4, null, [])];
  const numbers = (shown: Attention["issues"]) => shown.map((item) => item.issue.number);

  it("keeps all, those assigned to the viewer, or those the viewer opened, ignoring case", () => {
    expect(numbers(scopeIssues(issues, "all", "me"))).toEqual([1, 2, 3, 4]);
    expect(numbers(scopeIssues(issues, "assigned", "ME"))).toEqual([2]);
    expect(numbers(scopeIssues(issues, "created", "me"))).toEqual([1]);
  });

  it("has nothing of the viewer's own before the viewer is known", () => {
    expect(scopeIssues(issues, "assigned", null)).toEqual([]);
    expect(numbers(scopeIssues(issues, "all", null))).toEqual([1, 2, 3, 4]);
  });
});

describe("matchOptions", () => {
  const options = ["bug", "Docs", "good first issue"];

  it("offers every suggestion while the box is empty", () => {
    expect(matchOptions(options, "  ")).toEqual(options);
  });

  it("keeps the suggestions that hold the text, ignoring case", () => {
    expect(matchOptions(options, "DO")).toEqual(["Docs"]);
    expect(matchOptions(options, "first")).toEqual(["good first issue"]);
    expect(matchOptions(options, "nope")).toEqual([]);
  });

  it("offers every suggestion again once one is chosen", () => {
    expect(matchOptions(options, "bug")).toEqual(options);
  });
});

describe("activeFilters", () => {
  const none = { label: "", assignee: "", author: "" };

  it("lists nothing when only the mine toggles are on, as they show themselves", () => {
    expect(activeFilters(none, null)).toEqual([]);
    expect(activeFilters({ ...none, assignee: "@me", author: "@me" }, null)).toEqual([]);
  });

  it("lists the filters set in the order of the popover, each with the change that clears it", () => {
    const active = activeFilters(
      { label: " bug ", assignee: "ann", author: "bob", noLabel: false, noAssignee: false, sort: "comments" },
      "Org/App",
    );
    expect(active.map(({ key, text }) => [key, text])).toEqual([
      ["repo", "Repository: Org/App"],
      ["label", "Label: bug"],
      ["assignee", "Assignee: ann"],
      ["author", "Author: bob"],
    ]);
    expect(active.map((filter) => filter.clear)).toEqual([
      { repo: "" },
      { label: "" },
      { assignee: "" },
      { author: "" },
    ]);
  });

  it("lists no label and no assignee, and clears everything listed in one change", () => {
    const active = activeFilters({ ...none, noLabel: true, noAssignee: true, author: "@me" }, "Org/App");
    expect(active.map((filter) => filter.text)).toEqual(["Repository: Org/App", "No label", "No assignee"]);
    expect(clearAll(active)).toEqual({ repo: "", noLabel: false, noAssignee: false });
    expect(clearAll([])).toEqual({});
  });
});

import { describe, expect, it } from "vitest";
import type { Attention, RepoRow } from "../src/shared/board.ts";
import type { IssueSummary, PinState, RunSummary } from "../src/shared/types.ts";
import { filterIssues } from "../src/web/components/BoardTabs.tsx";
import { filterPins } from "../src/web/components/PinsTab.tsx";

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

describe("filterIssues", () => {
  const entry = (owner: string, name: string, number: number, title: string, labels: string[]) => ({
    row: { key: `${owner}/${name}`.toLowerCase(), owner, name, local: null, remote: null } as RepoRow,
    issue: { number, title, labels: labels.map((label) => ({ name: label, color: "ffffff" })) } as IssueSummary,
  });
  const issues: Attention["assignedIssues"] = [
    entry("Org", "App", 12, "Crash on start", ["bug"]),
    entry("Org", "Lib", 4, "Document the API", ["docs"]),
  ];
  const numbers = (shown: Attention["assignedIssues"]) => shown.map(({ issue }) => issue.number);

  it("matches the title, repo, number or a label", () => {
    expect(numbers(filterIssues(issues, ""))).toEqual([12, 4]);
    expect(numbers(filterIssues(issues, "CRASH"))).toEqual([12]);
    expect(numbers(filterIssues(issues, "org/lib"))).toEqual([4]);
    expect(numbers(filterIssues(issues, "#12"))).toEqual([12]);
    expect(numbers(filterIssues(issues, "docs"))).toEqual([4]);
    expect(numbers(filterIssues(issues, "nothing"))).toEqual([]);
  });
});

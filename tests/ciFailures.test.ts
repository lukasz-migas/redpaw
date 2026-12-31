import { describe, expect, it } from "vitest";
import { buildRows } from "../src/shared/board.ts";
import { ciFailures, commitFailureSources } from "../src/shared/ciFailures.ts";
import { groupRows } from "../src/shared/groups.ts";
import type { PinState, PullSummary, RemoteRepo, RunSummary } from "../src/shared/types.ts";

const mainSha = "a".repeat(40);
const pullSha = "b".repeat(40);
const pull: PullSummary = {
  number: 4,
  title: "My change",
  url: "https://github.com/Org/App/pull/4",
  author: "alice",
  isDraft: false,
  createdAt: "",
  updatedAt: "",
  headRef: "feature",
  headSha: pullSha,
  baseRef: "main",
  reviewDecision: null,
  reviewRequested: [],
  mergeable: "UNKNOWN",
  autoMerge: false,
  checks: "FAILURE",
};
const remote: RemoteRepo = {
  slug: "Org/App",
  url: "https://github.com/Org/App",
  isPrivate: false,
  isArchived: false,
  defaultBranch: "main",
  defaultBranchSha: mainSha,
  defaultBranchChecks: "FAILURE",
  pulls: [pull, { ...pull, number: 5, author: "someone-else" }, { ...pull, number: 6, checks: "SUCCESS" }],
  pullCount: 3,
  issues: [],
  issueCount: 0,
};
const run: RunSummary = {
  id: 42,
  runNumber: 12,
  title: "Changed the parser",
  event: "push",
  status: "completed",
  conclusion: "failure",
  sha: mainSha.slice(0, 7),
  url: "https://github.com/Org/App/actions/runs/42",
  createdAt: "",
  updatedAt: "",
};
const pin: PinState = {
  pin: { id: "ci", slug: "Org/APP", workflowId: 7, workflowName: "Tests", branch: "main" },
  runs: [run],
};

describe("CI failure inbox", () => {
  it("deduplicates all three reasons by repository and run, keeping the known job", () => {
    const rows = buildRows({ local: [], remote: { "org/app": remote, "org/other": { ...remote, slug: "Org/Other" } } });
    const sources = commitFailureSources(groupRows(rows, { name: "Work", repos: ["org/app"] }), "ALICE");
    const jobUrl = `${run.url}/job/123?pr=4`;
    const reads = new Map([
      [`org/app@${mainSha}`, { data: { checks: [{ name: "Tests", url: run.url }] } }],
      [`org/app@${pullSha}`, { data: { checks: [{ name: "Linux matrix", url: jobUrl }] } }],
    ]);
    expect([...sources.keys()]).toEqual([`org/app@${mainSha}`, `org/app@${pullSha}`]);
    expect(ciFailures(sources, reads, [pin])).toEqual([
      {
        key: "org/app#42",
        slug: "Org/APP",
        title: "Tests",
        url: jobUrl,
        runId: 42,
        jobId: 123,
        reasons: [
          { label: "Pinned workflow (Tests on main)", stale: false },
          { label: "Default branch (main)", stale: false },
          { label: "Your PR #4", stale: false },
        ],
      },
    ]);
    const otherPin = {
      ...pin,
      pin: { ...pin.pin, slug: "Org/Other" },
      runs: [{ ...run, url: "https://github.com/Org/Other/actions/runs/42" }],
    };
    expect(ciFailures(sources, reads, [pin, otherPin]).map(({ key }) => key)).toEqual(["org/app#42", "org/other#42"]);
  });

  it("keeps external checks and reports unresolved or stale reads with a fallback", () => {
    const rows = buildRows({ local: [], remote: { "org/app": { ...remote, stale: "unavailable" } } });
    const sources = commitFailureSources(rows, "alice");
    const reads = new Map([
      [`org/app@${mainSha}`, { data: { checks: [{ name: "Coverage", url: "https://ci.example.org/result" }] } }],
      [`org/app@${pullSha}`, { error: new Error("GitHub timed out") }],
    ]);
    expect(ciFailures(sources, reads, [{ ...pin, error: "unavailable" }])).toEqual([
      expect.objectContaining({ title: "Coverage", url: "https://ci.example.org/result" }),
      expect.objectContaining({
        title: "Failing checks",
        url: `${pull.url}/checks`,
        reasons: [{ label: "Your PR #4", stale: true }],
        warning: "Could not refresh checks. GitHub timed out",
      }),
      expect.objectContaining({ runId: 42, reasons: [{ label: "Pinned workflow (Tests on main)", stale: true }] }),
    ]);
  });

  it("drops an old pin failure and ignores lagging checks for its freshly recovered run", () => {
    const rows = buildRows({ local: [], remote: { "org/app": { ...remote, pulls: [] } } });
    const sources = commitFailureSources(rows, null);
    const reads = new Map([[`org/app@${mainSha}`, { data: { checks: [{ name: "Tests", url: run.url }] } }]]);
    expect(ciFailures(sources, reads, [{ ...pin, runs: [{ ...run, conclusion: "success" }, run] }])).toEqual([]);
    expect(
      ciFailures(new Map(), new Map(), [{ ...pin, runs: [{ ...run, id: 43, conclusion: "success" }, run] }]),
    ).toEqual([]);
  });

  it("preserves a failed commit check while the pin is still catching up", () => {
    const rows = buildRows({ local: [], remote: { "org/app": { ...remote, pulls: [] } } });
    const sources = commitFailureSources(rows, null);
    const url = `${run.url}/job/123`;
    const reads = new Map([[`org/app@${mainSha}`, { data: { checks: [{ name: "Tests", url }] } }]]);
    const live = { ...run, status: "in_progress", conclusion: null, jobs: [] };
    expect(ciFailures(sources, reads, [{ ...pin, runs: [live] }])).toEqual([
      expect.objectContaining({ runId: 42, jobId: 123, url }),
    ]);
  });

  it("keeps distinct external checks that share one dashboard link", () => {
    const rows = buildRows({ local: [], remote: { "org/app": { ...remote, pulls: [] } } });
    const sources = commitFailureSources(rows, null);
    const url = "https://ci.example.org/result";
    const checks = ["Coverage", "Lint"].map((name) => ({ name, url }));
    const reads = new Map([[`org/app@${mainSha}`, { data: { checks } }]]);
    expect(ciFailures(sources, reads, []).map(({ title }) => title)).toEqual(["Coverage", "Lint"]);
  });

  it("uses a job link already polled for a pinned run that's still in progress", () => {
    const job = {
      id: 123,
      name: "Linux",
      status: "completed",
      conclusion: "failure",
      url: `${run.url}/job/123`,
      steps: [],
    };
    const live = { ...run, status: "in_progress", conclusion: null, jobs: [job] };
    expect(ciFailures(new Map(), new Map(), [{ ...pin, runs: [live] }])).toEqual([
      expect.objectContaining({ runId: 42, jobId: 123, url: job.url }),
    ]);
  });

  it("includes failing authored PRs beyond the overview limit without reviving newer green results", () => {
    const rows = buildRows({
      local: [],
      remote: { "org/app": { ...remote, pullCount: 10, defaultBranchChecks: null } },
    });
    const older = { ...pull, slug: remote.slug, state: "open" as const, assignees: [], labels: [] };
    const sources = commitFailureSources(rows, "Alice", [
      { ...older, number: 6 },
      { ...older, number: 7, url: `${remote.url}/pull/7` },
      { ...older, number: 8, slug: "Other/Repo" },
      { ...older, number: 9, state: "closed" },
    ]);
    expect([...sources.values()].flatMap((source) => source.reasons.map(({ label }) => label))).toEqual([
      "Your PR #4",
      "Your PR #7",
    ]);
  });
});

import { describe, expect, it } from "vitest";
import type { Attention, RepoRow } from "../src/shared/board.ts";
import type {
  Pin,
  PinState,
  PullSummary,
  ReleaseRun,
  RetryItem,
  RunBump,
  RunRepo,
  RunSummary,
} from "../src/shared/types.ts";
import { diffAlerts, endedRetryAlerts, retryAlerts } from "../src/web/alerts.ts";
import { bumpMessage } from "../src/web/components/ReleaseRun.tsx";

const pin: Pin = { id: "org/app#7#main", slug: "Org/App", workflowId: 7, workflowName: "CI", branch: "main" };

function run(id: number, status: string, conclusion: string | null): RunSummary {
  return {
    id,
    runNumber: id,
    status,
    conclusion,
    title: "t",
    event: "push",
    sha: "abc",
    url: "u",
    createdAt: "d",
    updatedAt: "d",
  };
}

function pins(...runs: RunSummary[]): PinState[] {
  return [{ pin, runs }];
}

function review(number: number): Attention["reviewRequested"][number] {
  const row = { key: "org/app", name: "App", owner: "Org", local: null, remote: { slug: "Org/App" } } as RepoRow;
  return { row, pull: { number, title: `Change ${number}` } as PullSummary };
}

describe("diffAlerts", () => {
  it("stays quiet until a part of the board has loaded, and when nothing changed", () => {
    const loaded = { pins: pins(run(1, "completed", "failure")), reviews: [review(4)] };
    expect(diffAlerts({ pins: null, reviews: null }, loaded)).toEqual([]);
    expect(diffAlerts(loaded, loaded)).toEqual([]);
    expect(diffAlerts(loaded, { pins: null, reviews: null })).toEqual([]);
  });

  it("tells when the latest run of a pinned workflow starts and how it ends", () => {
    const passed = { pins: pins(run(1, "completed", "success")), reviews: null };
    const queued = { pins: pins(run(2, "queued", null), run(1, "completed", "success")), reviews: null };
    const running = { pins: pins(run(2, "in_progress", null)), reviews: null };
    const failed = { pins: pins(run(2, "completed", "failure")), reviews: null };

    expect(diffAlerts(passed, queued)).toEqual([
      {
        id: "run:org/app#7#main:2:running",
        mark: "busy",
        title: "CI started",
        body: "Org/App on main",
        href: "#/run/Org/App/2",
      },
    ]);
    expect(diffAlerts(queued, running)).toEqual([]); // queued and in progress are both "running"
    expect(diffAlerts(running, failed)).toMatchObject([{ mark: "bad", title: "CI failed", href: "#/run/Org/App/2" }]);
    expect(diffAlerts(failed, { pins: pins(run(2, "completed", "cancelled")), reviews: null })).toMatchObject([
      { mark: "off", title: "CI cancelled" },
    ]);
  });

  it("says nothing about a workflow that was just pinned or has no runs", () => {
    expect(
      diffAlerts({ pins: [], reviews: null }, { pins: pins(run(1, "completed", "failure")), reviews: null }),
    ).toEqual([]);
    expect(
      diffAlerts({ pins: pins(run(1, "completed", "failure")), reviews: null }, { pins: pins(), reviews: null }),
    ).toEqual([]);
    // the first run of a pinned workflow that had none
    expect(
      diffAlerts({ pins: pins(), reviews: null }, { pins: pins(run(1, "queued", null)), reviews: null }),
    ).toMatchObject([{ title: "CI started" }]);
  });

  it("tells about a review that was newly requested", () => {
    const before = { pins: null, reviews: [review(4)] };
    expect(diffAlerts(before, { pins: null, reviews: [review(4), review(9)] })).toEqual([
      {
        id: "review:org/app#9",
        mark: "review",
        title: "Review requested",
        body: "Org/App #9: Change 9",
        href: "#/pull/Org/App/9",
      },
    ]);
    expect(diffAlerts(before, { pins: null, reviews: [] })).toEqual([]);
  });
});

describe("release run alerts", () => {
  const bump = { upstream: "org/core", package: "core", version: "0.4.0", file: "pyproject.toml", state: "todo" };
  const repo = (fields: Partial<RunRepo>): RunRepo =>
    ({
      key: "org/app",
      name: "app",
      tag: "v1.0.0",
      mode: "ci-release",
      phase: "ready",
      problem: null,
      bumps: [],
      ...fields,
    }) as RunRepo;
  const release = (repos: RunRepo[], state: ReleaseRun["state"] = "running"): ReleaseRun =>
    ({ id: "r1", state, repos }) as ReleaseRun;
  const watched = (run: ReleaseRun | null | undefined) => ({ pins: null, reviews: null, run });

  it("alerts when a repo starts to need the user, once per wait", () => {
    const waiting = release([repo({ phase: "waiting" })]);
    const bumping = release([repo({ phase: "bump", bumps: [bump as RunBump] })]);
    expect(diffAlerts(watched(undefined), watched(bumping))).toEqual([]); // there when the page opened
    expect(diffAlerts(watched(waiting), watched(bumping))).toMatchObject([
      { mark: "release", title: "Raise app's requirements", body: "core>=0.4.0 in pyproject.toml", href: "#/releases" },
    ]);
    expect(diffAlerts(watched(bumping), watched(bumping))).toEqual([]);
    const failed = release([repo({ phase: "workflow", problem: { kind: "failed", message: "It failed" } })]);
    expect(diffAlerts(watched(bumping), watched(failed))).toMatchObject([{ mark: "bad", body: "It failed" }]);
  });

  it("alerts for a run just started and for a finished run", () => {
    const manual = release([repo({ phase: "workflow", mode: "manual" })]);
    expect(diffAlerts(watched(null), watched(manual))).toMatchObject([{ title: "Release app v1.0.0 on GitHub" }]);
    const done = release([repo({ phase: "done" })], "finished");
    expect(diffAlerts(watched(manual), watched(done))).toMatchObject([{ mark: "ok", title: "Release run finished" }]);
  });

  it("writes the commit message of a bump", () => {
    expect(bumpMessage([bump as RunBump, { ...bump, package: "util", version: "2.1" } as RunBump])).toBe(
      "build: require core>=0.4.0, util>=2.1",
    );
  });
});

describe("retry alerts (ADR 0028)", () => {
  const item = (id: string, state: RetryItem["state"], note: string, endedAt: string | null = "2026-12-15T18:00:00Z") =>
    ({ id, slug: "org/app", number: Number(id), action: "merge", method: "squash", state, note, endedAt }) as RetryItem;

  it("says how each retry that ended by itself went, once", () => {
    const retries = [
      item("1", "done", "Merged #1 (squash)"),
      item("2", "dropped", "It was closed"),
      item("3", "not-needed", "It was merged"),
      item("4", "expired", "Gave up: it waited over 24 hours"),
      item("5", "waiting", "GitHub secondary rate limit reached", null),
      item("6", "done", "Merged #6 (squash)"),
    ];
    expect(retryAlerts(retries, new Set(["6"]))).toEqual([
      {
        id: "retry:1:done",
        mark: "ok",
        title: "Retried merge #1 (squash)",
        body: "org/app: Merged #1 (squash)",
        href: "#/pull/org/app/1",
      },
      {
        id: "retry:2:dropped",
        mark: "bad",
        title: "Could not retry merge #2 (squash)",
        body: "org/app: It was closed",
        href: "#/pull/org/app/2",
      },
      {
        id: "retry:3:not-needed",
        mark: "off",
        title: "Did not retry merge #3 (squash)",
        body: "org/app: It was merged",
        href: "#/pull/org/app/3",
      },
      {
        id: "retry:4:expired",
        mark: "bad",
        title: "Could not retry merge #4 (squash)",
        body: "org/app: Gave up: it waited over 24 hours",
        href: "#/pull/org/app/4",
      },
    ]);
  });

  it("gives none for one the user cancelled or did by hand", () => {
    expect(retryAlerts([item("1", "cancelled", "Cancelled"), item("2", "done", "Done by hand")], new Set())).toEqual(
      [],
    );
  });

  it("alerts on a page's first look what ended since the browser last looked, then what ended since the page's last look", () => {
    const ids = (alerts: { id: string }[]) => alerts.map((alert) => alert.id);
    const ended = [item("1", "done", "Merged #1 (squash)"), item("2", "done", "Merged #2 (squash)")];
    // the browser's very first look only remembers
    expect(endedRetryAlerts(null, ended, null)).toEqual([]);
    // a page's first look: all but those the browser stored as seen
    expect(ids(endedRetryAlerts(undefined, ended, ["1"]))).toEqual(["retry:2:done"]);
    // a later look alerts what ended since, also when another open page stored it as seen already
    const before = [item("1", "done", "Merged #1 (squash)"), item("2", "waiting", "Rate limit", null)];
    expect(ids(endedRetryAlerts(before, ended, ["1", "2"]))).toEqual(["retry:2:done"]);
  });
});

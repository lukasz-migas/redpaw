import { describe, expect, it } from "vitest";
import type { Attention, RepoRow } from "../src/shared/board.ts";
import type {
  IssueNotification,
  LocalRepo,
  Pin,
  PinState,
  PullSummary,
  ReleaseRun,
  RetryItem,
  RunBump,
  RunRepo,
  RunSummary,
  WorktreeState,
} from "../src/shared/types.ts";
import { commitAlerts, diffAlerts, endedRetryAlerts, issueAlerts, retryAlerts } from "../src/web/alerts.ts";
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

describe("issue alerts", () => {
  const assignment: IssueNotification = {
    threadId: "1",
    reason: "assign",
    lastReadAt: null,
    slug: "Org/App",
    number: 42,
    title: "Fix the issue",
  };
  const mention = { ...assignment, reason: "mention" } as const;
  const enabled = { assign: true, mention: true };
  const repos = ["org/app"];

  it("stays quiet on the first read and opens the issue page for either reason", () => {
    expect(issueAlerts({ repos, items: [assignment] }, undefined, new Set(), enabled)).toEqual([]);
    expect(issueAlerts({ repos, items: [assignment, mention] }, repos, new Set(), enabled)).toMatchObject([
      {
        mark: "assign",
        title: "Issue assigned to you",
        body: "Org/App #42: Fix the issue",
        href: "#/issue/Org/App/42",
      },
      { mark: "mention", title: "You were mentioned in an issue", href: "#/issue/Org/App/42" },
    ]);
  });

  it("shows a thread and reason once per unread cycle, even if a poll omits it", () => {
    const seen = new Set<string>();
    expect(issueAlerts({ repos, items: [mention, mention] }, repos, seen, enabled)).toHaveLength(1);
    expect(issueAlerts({ repos, items: [] }, repos, seen, enabled)).toEqual([]);
    expect(issueAlerts({ repos, items: [{ ...mention, title: "New title" }] }, repos, seen, enabled)).toEqual([]);
    const unreadAgain = { ...mention, lastReadAt: "2026-12-01T10:00:00Z" };
    expect(issueAlerts({ repos, items: [unreadAgain] }, repos, seen, enabled)).toHaveLength(1);
  });

  it("mutes each kind separately and remembers muted alerts", () => {
    const seen = new Set<string>();
    const feed = { repos, items: [assignment, mention] };
    expect(issueAlerts(feed, repos, seen, { ...enabled, assign: false })).toMatchObject([{ mark: "mention" }]);
    expect(issueAlerts(feed, repos, seen, enabled)).toEqual([]);
    expect(issueAlerts(feed, repos, new Set(), { ...enabled, mention: false })).toMatchObject([{ mark: "assign" }]);
  });

  it("baselines unread issues in newly visible repos and still alerts from repos already watched", () => {
    const seen = new Set<string>();
    const old = { ...mention, threadId: "2", slug: "Org/New" };
    const expanded = { repos: ["org/app", "org/new"], items: [old, mention] };
    expect(issueAlerts(expanded, repos, seen, enabled)).toMatchObject([{ href: "#/issue/Org/App/42" }]);
    expect(issueAlerts(expanded, expanded.repos, seen, enabled)).toEqual([]);
    const fresh = { ...old, threadId: "3", number: 43 };
    expect(issueAlerts({ ...expanded, items: [fresh, old] }, expanded.repos, seen, enabled)).toMatchObject([
      { href: "#/issue/Org/New/43" },
    ]);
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

describe("commitAlerts", () => {
  const clone = (
    name: string,
    behind: number,
    over: Partial<LocalRepo> = {},
    tree: Partial<WorktreeState> = {},
  ): LocalRepo => ({
    path: `/r/${name}`,
    name,
    origin: true,
    slug: `Org/${name}`,
    worktrees: [
      {
        path: `/r/${name}`,
        branch: "main",
        head: "abc1234",
        upstream: "origin/main",
        ahead: 0,
        behind,
        changed: 0,
        untracked: 0,
        conflicted: 0,
        isMain: true,
        ...tree,
      },
    ],
    lastCommit: null,
    ...over,
  });

  it("tells when a branch that was up to date falls behind its upstream, with a link to the repo", () => {
    expect(commitAlerts([clone("app", 0)], [clone("app", 3)])).toEqual([
      {
        id: "commits:/r/app:main@abc1234+3",
        mark: "commits",
        title: "app: new commits to pull",
        body: "main is 3 commits behind",
        href: "#/repo/org/app",
      },
    ]);
  });

  it("stays quiet for a branch behind already, a new clone, a switched branch and a branch without upstream", () => {
    expect(commitAlerts([clone("app", 1)], [clone("app", 4)])).toEqual([]);
    expect(commitAlerts([], [clone("app", 4)])).toEqual([]);
    const switched = clone("app", 2, {}, { branch: "feature", upstream: "origin/feature" });
    expect(commitAlerts([clone("app", 0)], [switched])).toEqual([]);
    const untracked = (behind: number) => clone("app", behind, {}, { upstream: null });
    expect(commitAlerts([untracked(0)], [untracked(2)])).toEqual([]);
  });

  it("covers the default branch no worktree has checked out", () => {
    const idle = (behind: number) =>
      clone("app", 0, {
        idleDefault: { name: "main", head: "def5678", upstream: "origin/main", upstreamOid: null, ahead: 0, behind },
      });
    expect(commitAlerts([idle(0)], [idle(1)]).map((alert) => alert.body)).toEqual(["main is 1 commit behind"]);
  });

  it("puts four or more repos with new commits in one alert", () => {
    const names = ["a", "b", "c", "d"];
    const alerts = commitAlerts(
      names.map((name) => clone(name, 0)),
      names.map((name) => clone(name, 1)),
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ title: "New commits to pull in 4 repos", body: "a, b, c, d", href: "#/repos" });
  });
});

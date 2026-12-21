import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  byDate,
  myCommits,
  myGitHubActivity,
  recentGitHubActivity,
  SEARCH_REUSE_MS,
  searchBound,
  standupMaterial,
  validRange,
} from "../src/server/activity.ts";
import { Cache } from "../src/server/config.ts";
import {
  activityMarkdown,
  groupActivity,
  presetRange,
  presetStart,
  summarizeActivity,
} from "../src/shared/activity.ts";
import type { ActivityItem, LocalRepo } from "../src/shared/types.ts";
import { ActivitySummaryPanel, niceTicks } from "../src/web/components/ActivitySummary.tsx";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: (file: string, ...rest: unknown[]) => {
      if (file !== "gh") return (actual.execFile as (...args: unknown[]) => unknown)(file, ...rest);
      const done = rest.at(-1) as (error: null, out: string, err: string) => void;
      done(null, "test-token\n", "");
    },
  };
});

const item = (extra: Partial<ActivityItem>): ActivityItem => ({
  kind: "commit",
  repo: "org/app",
  title: "Fix",
  date: "2026-03-04T10:00:00",
  url: null,
  number: null,
  sha: null,
  key: null,
  ...extra,
});

describe("activity ranges and grouping", () => {
  // a Wednesday
  const today = new Date(2026, 2, 4, 15);

  it("turns presets into local date ranges ending today", () => {
    expect(presetRange("24h", today)).toEqual({ from: "2026-03-03", to: "2026-03-04" });
    expect(presetRange("7d", today)).toEqual({ from: "2026-02-26", to: "2026-03-04" });
    expect(presetRange("30d", today)).toEqual({ from: "2026-02-03", to: "2026-03-04" });
  });

  it("starts the past 24 hours a day before now, and the others at the start of a day", () => {
    expect(presetStart("24h", today)).toBe(new Date(2026, 2, 3, 15).getTime());
    expect(presetStart("7d", today)).toBeNull();
  });

  it("says in the standup material where a window that starts mid-day begins", () => {
    const since = new Date(2026, 2, 3, 15, 30).getTime();
    expect(standupMaterial([], "2026-03-03", "2026-03-04", since)).toContain(
      "Activity from 2026-03-03 15:30 to 2026-03-04",
    );
    expect(standupMaterial([], "2026-03-03", "2026-03-04")).toContain("Activity from 2026-03-03 to 2026-03-04");
  });

  it("accepts ordered dates at most two months apart", () => {
    expect(validRange("2026-03-01", "2026-03-04")).toBe(true);
    expect(validRange("2026-03-04", "2026-03-04")).toBe(true);
    expect(validRange("2026-03-05", "2026-03-04")).toBe(false);
    expect(validRange("2026-01-01", "2026-06-01")).toBe(false);
    expect(validRange("2026-03-01; rm", "2026-03-04")).toBe(false);
    expect(validRange(undefined, "2026-03-04")).toBe(false);
  });

  it("groups by day, newest first, then by repo, and writes markdown", () => {
    const items = [
      item({ title: "Old", date: "2026-03-03T09:00:00" }),
      item({ title: "Fix", sha: "abcdef1234" }),
      item({ kind: "pull-opened", repo: "org/web", title: "Add page", number: 5, date: "2026-03-04T11:00:00" }),
    ];
    const days = groupActivity(items);
    expect(days.map((day) => day.day)).toEqual(["2026-03-04", "2026-03-03"]);
    expect(days[0]?.repos.map((repo) => repo.repo)).toEqual(["org/web", "org/app"]);
    expect(activityMarkdown(items)).toBe(
      [
        "### 2026-03-04",
        "- **org/web**",
        "  - Opened pull request #5: Add page",
        "- **org/app**",
        "  - Fix",
        "",
        "### 2026-03-03",
        "- **org/app**",
        "  - Old",
      ].join("\n"),
    );
    expect(standupMaterial(items, "2026-03-03", "2026-03-04")).toContain("2026-03-04 pull-opened org/web #5: Add page");
  });

  it("orders by the moment each happened, whatever offset it was written with", () => {
    const items = [
      item({ title: "older, written ahead of UTC", date: "2026-12-10T01:00:00+02:00" }),
      item({ title: "newer, in UTC", date: "2026-12-09T23:30:00Z" }),
    ];
    expect(byDate(items).map((entry) => entry.title)).toEqual(["newer, in UTC", "older, written ahead of UTC"]);
  });

  it("dates standup lines by the local day, as the timeline groups them", () => {
    const late = new Date(2026, 2, 4, 23, 30); // local time, whatever the zone
    const items = [item({ kind: "pull-opened", number: 5, date: late.toISOString() })];
    expect(standupMaterial(items, "2026-03-04", "2026-03-04")).toContain("2026-03-04 pull-opened org/app #5");
    expect(groupActivity(items).map((day) => day.day)).toEqual(["2026-03-04"]);
  });

  it("bounds GitHub searches by local days, with this machine's offset", () => {
    const start = searchBound("2026-03-04", "00:00:00");
    const end = searchBound("2026-03-04", "23:59:59");
    expect(start).toMatch(/^2026-03-04T00:00:00[+-]\d{2}:\d{2}$/);
    expect(Date.parse(start)).toBe(new Date(2026, 2, 4).getTime());
    expect(Date.parse(end)).toBe(new Date(2026, 2, 4, 23, 59, 59).getTime());
  });
});

describe("myCommits", () => {
  let root: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim();
  const commitAs = (email: string, message: string, date: string) => {
    writeFileSync(path.join(root, "a.txt"), `${message}\n`);
    git("add", ".");
    execFileSync(
      "git",
      ["-c", `user.email=${email}`, "-c", "user.name=T", "-c", "commit.gpgsign=false", "commit", "-qm", message],
      { cwd: root, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } },
    );
  };
  const repo = (): LocalRepo => ({
    path: root,
    name: "app",
    origin: false,
    slug: null,
    worktrees: [],
    lastCommit: null,
  });

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-activity-")));
    git("init", "-q", "-b", "main");
    git("config", "user.email", "me@x");
    commitAs("me@x", "Mine before", "2026-03-01T12:00:00");
    commitAs("me@x", "Mine in range", "2026-03-03T12:00:00");
    commitAs("other@x", "Someone else", "2026-03-03T13:00:00");
    // on another branch, still counted
    git("checkout", "-q", "-b", "side");
    commitAs("me@x", "Mine on a branch", "2026-03-04T08:00:00");
    // a stash made in the range is not work on a branch
    writeFileSync(path.join(root, "a.txt"), "half done\n");
    execFileSync("git", ["-c", "user.email=me@x", "-c", "user.name=T", "stash", "-q"], {
      cwd: root,
      env: { ...process.env, GIT_AUTHOR_DATE: "2026-03-04T09:00:00", GIT_COMMITTER_DATE: "2026-03-04T09:00:00" },
    });
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("reads the commits of the clone's git user on every branch, in the range", async () => {
    const commits = await myCommits(repo(), "2026-03-02", "2026-03-04");
    expect(commits.map((commit) => commit.title)).toEqual(["Mine on a branch", "Mine in range"]);
    expect(commits[0]).toMatchObject({ kind: "commit", repo: "app", key: root, url: null });
    expect(commits[0]?.sha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("counts the lines each commit changed and marks the ones on a remote-tracking branch as pushed", async () => {
    git("update-ref", "refs/remotes/origin/main", "main");
    const commits = await myCommits(repo(), "2026-03-01", "2026-03-04");
    git("update-ref", "-d", "refs/remotes/origin/main");
    expect(commits.map(({ title, additions, deletions, pushed }) => ({ title, additions, deletions, pushed }))).toEqual(
      [
        { title: "Mine on a branch", additions: 1, deletions: 1, pushed: false },
        { title: "Mine in range", additions: 1, deletions: 1, pushed: true },
        { title: "Mine before", additions: 1, deletions: 0, pushed: true },
      ],
    );
  });
});

describe("recentGitHubActivity", () => {
  it("reuses the searches of a range for a while, but not a failed one", async () => {
    let calls = 0;
    let fail = true;
    vi.stubGlobal("fetch", async () => {
      calls += 1;
      return fail
        ? new Response("limit", { status: 403 })
        : new Response(JSON.stringify({ items: [] }), { status: 200 });
    });
    const cache = new Cache(":memory:");
    const search = (from: string, now: number) => recentGitHubActivity(cache, "me", from, "2026-03-10", now);
    await expect(search("2026-03-01", 0)).rejects.toThrow("403");
    const failed = calls;
    fail = false;
    await search("2026-03-01", 1);
    expect(calls).toBe(failed + 5);
    // the same range again, inside the window: no new searches
    await search("2026-03-01", SEARCH_REUSE_MS - 1);
    expect(calls).toBe(failed + 5);
    // another range searches
    await search("2026-03-02", 2);
    expect(calls).toBe(failed + 10);
    // after the window: searches again
    await search("2026-03-01", SEARCH_REUSE_MS + 1);
    expect(calls).toBe(failed + 15);
    vi.unstubAllGlobals();
  });
});

describe("summarizeActivity", () => {
  it("plots a window that starts mid-day by hour, from the hour it starts in", () => {
    const since = new Date(2026, 2, 3, 15, 30).getTime();
    const summary = summarizeActivity(
      [item({ date: "2026-03-03T16:10:00" }), item({ date: "2026-03-04T09:30:00" })],
      "2026-03-03",
      "2026-03-04",
      since,
    );
    expect(summary.unit).toBe("hour");
    expect(summary.timeline).toHaveLength(24);
    expect(summary.timeline[0]?.key).toBe("15");
    expect(summary.timeline.at(-1)?.key).toBe("14");
    expect(summary.timeline.find((bar) => bar.key === "16")?.total).toBe(1);
    expect(summary.timeline.find((bar) => bar.key === "09")?.total).toBe(1);
  });

  it("totals each kind, the lines and pushed commits, and fills every day of the range", () => {
    const summary = summarizeActivity(
      [
        item({ sha: "a", additions: 10, deletions: 2, pushed: true, date: "2026-03-02T09:00:00" }),
        item({ sha: "b", additions: 5, deletions: 0, pushed: false, date: "2026-03-04T15:00:00" }),
        item({ kind: "review", repo: "org/web", number: 7, date: "2026-03-04T11:00:00" }),
      ],
      "2026-03-02",
      "2026-03-04",
    );
    expect(summary).toMatchObject({ pushed: 1, additions: 15, deletions: 2, unit: "day" });
    expect(summary.counts).toMatchObject({ commit: 2, review: 1, "pull-merged": 0 });
    expect(summary.timeline.map((bar) => [bar.key, bar.total])).toEqual([
      ["2026-03-02", 1],
      ["2026-03-03", 0],
      ["2026-03-04", 2],
    ]);
    expect(summary.repos.map((bar) => [bar.key, bar.total])).toEqual([
      ["org/app", 2],
      ["org/web", 1],
    ]);
  });

  it("counts by hour for a single day", () => {
    const summary = summarizeActivity([item({ date: "2026-03-04T09:30:00" })], "2026-03-04", "2026-03-04");
    expect(summary.unit).toBe("hour");
    expect(summary.timeline).toHaveLength(24);
    expect(summary.timeline[9]).toMatchObject({ key: "09", total: 1 });
  });

  it("folds the least active repos into Other", () => {
    const items = Array.from({ length: 10 }, (_, index) =>
      Array.from({ length: 10 - index }, () => item({ repo: `org/r${index}` })),
    ).flat();
    const repos = summarizeActivity(items, "2026-03-04", "2026-03-04").repos;
    expect(repos.map((bar) => bar.key)).toEqual([
      "org/r0",
      "org/r1",
      "org/r2",
      "org/r3",
      "org/r4",
      "org/r5",
      "org/r6",
      "org/r7",
      "Other",
    ]);
    // r8 has 2 items and r9 has 1
    expect(repos.at(-1)).toMatchObject({ total: 3, counts: { commit: 3 } });
  });
});

describe("niceTicks", () => {
  it("steps by 1, 2 or 5 times a power of ten from 0 past the largest value", () => {
    expect(niceTicks(164)).toEqual([0, 100, 200]);
    expect(niceTicks(253)).toEqual([0, 100, 200, 300]);
    expect(niceTicks(5)).toEqual([0, 2, 4, 6]);
    expect(niceTicks(1)).toEqual([0, 1]);
    expect(niceTicks(30)).toEqual([0, 10, 20, 30]);
  });
});

describe("ActivitySummaryPanel", () => {
  const summary = summarizeActivity(
    [
      item({ sha: "a", additions: 12, deletions: 3, pushed: true }),
      item({ kind: "pull-merged", repo: "org/web", number: 2, date: "2026-03-04T11:00:00" }),
    ],
    "2026-03-04",
    "2026-03-04",
  );
  const render = (github: boolean) =>
    renderToString(createElement(ActivitySummaryPanel, { summary, github })).replace(/<!-- -->/g, "");

  it("shows the totals in cards and draws both plots", () => {
    const html = render(true);
    expect(html).toContain("1 pushed");
    expect(html).toContain("+12");
    expect(html).toContain("-3");
    expect(html).toContain("PRs merged");
    expect(html).toContain('aria-label="Activity per hour"');
    expect(html).toContain("org/web");
  });

  it("shows a dash rather than zero when GitHub was not read", () => {
    const html = render(false);
    expect(html).toContain("GitHub not read");
    expect(html).not.toContain("updated in range");
  });
});

describe("myGitHubActivity", () => {
  it("reads further pages while a search comes back full", async () => {
    const pages: string[] = [];
    const result = (number: number) => ({
      title: `Pull ${number}`,
      number,
      html_url: `https://github.com/org/app/pull/${number}`,
      repository_url: "https://api.github.com/repos/org/app",
      created_at: "2026-03-03T10:00:00Z",
      updated_at: "2026-03-03T10:00:00Z",
      closed_at: null,
    });
    vi.stubGlobal("fetch", async (url: string) => {
      const params = new URL(url).searchParams;
      const page = Number(params.get("page"));
      const opened = (params.get("q") ?? "").includes("created:") && (params.get("q") ?? "").includes("is:pr");
      if (opened) pages.push(String(page));
      const count = opened ? (page === 1 ? 100 : 30) : 0;
      return new Response(JSON.stringify({ items: Array.from({ length: count }, (_, i) => result(page * 1000 + i)) }), {
        status: 200,
      });
    });
    const items = await myGitHubActivity(new Cache(":memory:"), "me", "2026-03-02", "2026-03-04");
    vi.unstubAllGlobals();
    expect(pages).toEqual(["1", "2"]);
    expect(items.filter((entry) => entry.kind === "pull-opened")).toHaveLength(130);
  });

  it("asks the search API for each kind and dates each result by what happened", async () => {
    const queries: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const q = new URL(url).searchParams.get("q") ?? "";
      queries.push(q);
      const items = q.includes("merged:")
        ? [
            {
              title: "Add login",
              number: 3,
              html_url: "https://github.com/org/app/pull/3",
              repository_url: "https://api.github.com/repos/org/app",
              created_at: "2026-03-01T00:00:00Z",
              updated_at: "2026-03-04T10:00:00Z",
              closed_at: "2026-03-03T10:00:00Z",
              pull_request: { merged_at: "2026-03-03T10:00:00Z" },
            },
          ]
        : [];
      return new Response(JSON.stringify({ items }), { status: 200 });
    });
    const items = await myGitHubActivity(new Cache(":memory:"), "me", "2026-03-02", "2026-03-04");
    vi.unstubAllGlobals();
    const range = `${searchBound("2026-03-02", "00:00:00")}..${searchBound("2026-03-04", "23:59:59")}`;
    expect(queries).toContain(`is:pr author:me merged:${range}`);
    expect(queries).toContain(`is:pr reviewed-by:me -author:me updated:${range}`);
    expect(items).toEqual([
      {
        kind: "pull-merged",
        repo: "org/app",
        title: "Add login",
        date: "2026-03-03T10:00:00Z",
        url: "https://github.com/org/app/pull/3",
        number: 3,
        sha: null,
        key: null,
      },
    ]);
  });
});

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  forgetGitHubHistory,
  INSIGHTS_REUSE_MS,
  parseHistory,
  readGitHubHistory,
  readHistory,
  recentGitHubHistory,
} from "../src/server/insights.ts";
import {
  bucketsBefore,
  buildInsights,
  type CommitHistory,
  calendarWeeks,
  type GitHubHistory,
  hotspots,
  type InsightPull,
  insightBuckets,
  insightRange,
  insightUnit,
  isBotName,
  lineTotals,
  median,
  oldestOpen,
  peopleStats,
  perBucket,
  pullFlow,
  touches,
  weekHours,
  within,
  withoutBots,
} from "../src/shared/insights.ts";
import type { LocalRepo, RemoteRepo } from "../src/shared/types.ts";
import { heatLevel } from "../src/web/components/InsightPlots.tsx";
import { InsightsTab, span } from "../src/web/components/InsightsTab.tsx";
import type { RepoParams } from "../src/web/route.ts";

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

afterEach(() => vi.unstubAllGlobals());

// a Wednesday
const NOW = new Date(2026, 2, 4, 15).getTime();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();

const history: CommitHistory = {
  branch: "main",
  authors: [
    { name: "Ada", email: "ada@work.example" },
    { name: "Ada", email: "ada@home.example" },
    { name: "renovate[bot]", email: "29139614+renovate[bot]@users.noreply.github.com" },
    { name: "Bo", email: "7+bo-dev@users.noreply.github.com" },
  ],
  paths: ["src/a.ts", "package-lock.json", "README.md"],
  commits: [
    {
      sha: "c1",
      subject: "Add a",
      date: iso(NOW - HOUR),
      author: 0,
      files: [
        [0, 10, 2],
        [1, 500, 100],
      ],
    },
    { sha: "c2", subject: "Fix a", date: iso(NOW - 2 * DAY), author: 1, files: [[0, 1, 1]] },
    { sha: "c3", subject: "Update deps", date: iso(NOW - 3 * DAY), author: 2, files: [[1, 40, 40]] },
    { sha: "c4", subject: "Docs", date: iso(NOW - 40 * DAY), author: 3, files: [[2, 5, 0]] },
  ],
  lines: true,
  releases: [{ tag: "v1.0.0", date: iso(NOW - 10 * DAY) }],
  completeSince: null,
};

const pull = (number: number, opened: number, extra: Partial<InsightPull> = {}): InsightPull => ({
  number,
  title: `Pull ${number}`,
  author: "ada-dev",
  isDraft: false,
  createdAt: iso(opened),
  closedAt: null,
  mergedAt: null,
  reviews: [],
  ...extra,
});

const github: GitHubHistory = {
  open: [
    { ...pull(1, NOW - 400 * DAY), author: "renovate[bot]" },
    { ...pull(2, NOW - 300 * DAY), title: "Forgotten work" },
  ],
  pulls: [
    pull(5, NOW - 5 * DAY, {
      mergedAt: iso(NOW - 4 * DAY),
      closedAt: iso(NOW - 4 * DAY),
      reviews: [
        // the author's own reply, then a bot, then a person
        { author: "ada-dev", at: iso(NOW - 5 * DAY + HOUR) },
        { author: "copilot[bot]", at: iso(NOW - 5 * DAY + 2 * HOUR) },
        { author: "bo-dev", at: iso(NOW - 5 * DAY + 6 * HOUR) },
      ],
    }),
    pull(6, NOW - 2 * DAY, { mergedAt: iso(NOW - 2 * DAY + HOUR / 2), closedAt: iso(NOW - 2 * DAY + HOUR / 2) }),
    pull(7, NOW - 3 * DAY, { closedAt: iso(NOW - DAY) }),
  ],
  issues: [{ number: 8, title: "Broken", author: "bo-dev", createdAt: iso(NOW - DAY), closedAt: null }],
  comments: [
    { number: 8, on: "issue", author: "ada-dev", at: iso(NOW - HOUR) },
    { number: 5, on: "review", author: "bo-dev", at: iso(NOW - 4.5 * DAY) },
  ],
  accounts: {
    "ada-dev": { login: "ada-dev", avatar: "https://avatars.example/ada", bot: false },
    "bo-dev": { login: "bo-dev", avatar: null, bot: false },
    "copilot[bot]": { login: "copilot[bot]", avatar: null, bot: true },
  },
  logins: { "ada@work.example": "ada-dev" },
  completeSince: { pulls: null, issues: null, comments: null },
};

const counted = { generated: false };

describe("insight periods", () => {
  it("covers whole days up to today and the same length before them", () => {
    const { range, previous } = insightRange("30d", NOW, null);
    expect(range).toEqual({ from: new Date(2026, 1, 3).getTime(), to: new Date(2026, 2, 5).getTime() });
    expect(previous).toEqual({ from: new Date(2026, 0, 4).getTime(), to: range.from });
  });

  it("starts at the last release, and has nothing to compare all time with", () => {
    const released = NOW - 10 * DAY;
    const { range, previous } = insightRange("release", NOW, iso(released));
    expect(range.from).toBe(released);
    expect((previous?.to ?? 0) - (previous?.from ?? 0)).toBe(range.to - range.from);
    expect(insightRange("all", NOW, null)).toMatchObject({ range: { from: Number.NEGATIVE_INFINITY }, previous: null });
    expect(insightRange("release", NOW, null).previous).toBeNull();
  });

  it.each(["day", "week", "month", "quarter"] as const)(
    "cuts a range into %ss without gaps, the last one whole",
    (unit) => {
      const range = { from: new Date(2025, 10, 12, 9).getTime(), to: new Date(2026, 2, 5).getTime() };
      const buckets = insightBuckets(range, unit);
      expect(buckets[0]?.from).toBe(range.from);
      expect(buckets.at(-1)?.to).toBe(range.to);
      for (let i = 1; i < buckets.length; i += 1) expect(buckets[i]?.from).toBe(buckets[i - 1]?.to);
      const items = [range.from - 1, range.from, range.to - 1, range.to].map((at) => ({ at }));
      const sums = perBucket(items, buckets);
      expect([sums[0], sums.at(-1), sums.reduce((sum, value) => sum + value, 0)]).toEqual([1, 1, 2]);
    },
  );

  it("counts by a longer step the longer the range is", () => {
    expect(insightUnit(insightRange("30d", NOW, null).range)).toBe("day");
    expect(insightUnit(insightRange("90d", NOW, null).range)).toBe("day");
    expect(insightUnit(insightRange("1y", NOW, null).range)).toBe("week");
    expect(insightUnit({ from: NOW - 1000 * DAY, to: NOW })).toBe("month");
  });

  it("takes bigger steps on a phone, so no period of ten years or less has more than 45 bars", () => {
    const days = { "30d": 30, "90d": 90, "200d": 200, "1y": 365, "3y": 1100, "10y": 3652 };
    const plotted = Object.entries(days).map(([name, length]) => {
      const range = { from: NOW - length * DAY, to: NOW };
      const unit = insightUnit(range, true);
      expect(insightBuckets(range, unit).length).toBeLessThanOrEqual(45);
      return [name, unit];
    });
    expect(Object.fromEntries(plotted)).toEqual({
      "30d": "day",
      "90d": "week",
      "200d": "week",
      "1y": "month",
      "3y": "month",
      "10y": "quarter",
    });
  });

  it("starts quarters in January, April, July and October", () => {
    const range = { from: new Date(2025, 10, 12).getTime(), to: new Date(2026, 7, 5).getTime() };
    const starts = insightBuckets(range, "quarter").map(({ from }) => new Date(from).toDateString());
    expect(starts).toEqual(["Wed Nov 12 2025", "Thu Jan 01 2026", "Wed Apr 01 2026", "Wed Jul 01 2026"]);
  });

  it.each([
    [100, "day"],
    [150, "week"],
    [230, "month"],
    [262, "month"],
    [1500, "quarter"],
  ] as const)("compares steps of the same length since a release %i days ago, by %s", (days, unit) => {
    const { range, previous } = insightRange("release", NOW, iso(NOW - days * DAY));
    const older = previous as { from: number; to: number };
    expect(insightUnit(range, days > 120)).toBe(unit);
    const buckets = insightBuckets(range, unit);
    const before = bucketsBefore(buckets, older);
    expect([before[0]?.from, before.at(-1)?.to]).toEqual([older.from, older.to]);
    for (let i = 1; i < before.length; i += 1) expect(before[i]?.from).toBe(before[i - 1]?.to);
    // the clocks can go forward in one step and back in the one it faces, an hour each
    const length = ({ from, to }: { from: number; to: number }) => to - from;
    for (const [i, bucket] of buckets.entries()) {
      expect(Math.abs(length(bucket) - length(before[i] ?? bucket))).toBeLessThanOrEqual(2 * HOUR);
    }
  });

  it("compares whole days with whole days when the clocks change", () => {
    const { range, previous } = insightRange("90d", new Date(2026, 4, 20).getTime(), null);
    const older = previous as { from: number; to: number };
    expect(bucketsBefore(insightBuckets(range, "day"), older)).toEqual(insightBuckets(older, "day"));
  });
});

describe("counting insights", () => {
  it("leaves out lines in lock files unless asked, and says how many", () => {
    const { events, generated } = buildInsights(history, null, counted);
    expect(events.find(({ sha }) => sha === "c1")).toMatchObject({ additions: 10, deletions: 2 });
    expect(generated.map(({ lines }) => lines)).toEqual([600, 80]);
    // the commit still counts, only its lines do not
    expect(events).toHaveLength(4);
    const all = buildInsights(history, null, { generated: true });
    expect(lineTotals(all.events)).toEqual({ additions: 556, deletions: 143 });
    expect(all.generated).toEqual([]);
  });

  it("joins the emails of a person with their GitHub account", () => {
    const { events, people } = buildInsights(history, github, counted);
    const stats = peopleStats(events, people, []);
    const ada = stats.find(({ person }) => person.key === "ada-dev");
    expect(ada?.person).toMatchObject({ name: "Ada", login: "ada-dev", avatar: "https://avatars.example/ada" });
    // both emails; a pull request someone closed is not something its author did
    expect(ada?.counts).toMatchObject({ commit: 2, "pull-opened": 3, "pull-merged": 2, "pull-closed": 0, comment: 1 });
    expect(stats.find(({ person }) => person.key === "bo-dev")?.counts).toMatchObject({ commit: 1, review: 1 });
    expect(stats.filter(({ person }) => person.name === "Ada")).toHaveLength(1);
  });

  it("leaves out what bots did", () => {
    const { events, people } = withoutBots(buildInsights(history, github, counted));
    expect(events.map(({ sha }) => sha)).not.toContain("c3");
    expect(peopleStats(events, people, []).some(({ person }) => person.bot)).toBe(false);
    expect(["renovate[bot]", "Dependabot", "github-actions"].every(isBotName)).toBe(true);
    expect(["Robot", "abbot", "ada"].some(isBotName)).toBe(false);
  });

  it("names the hotspots by commits, and finds the commits behind one", () => {
    const { events } = buildInsights(history, null, { generated: true });
    expect(hotspots(events, "files", 2)).toEqual([
      { place: "package-lock.json", commits: 2, lines: 680 },
      { place: "src/a.ts", commits: 2, lines: 14 },
    ]);
    const root = hotspots(events, "folders", 5).find(({ place }) => place === "/");
    expect(root).toMatchObject({ commits: 3 });
    for (const { place, commits } of [...hotspots(events, "files", 9), ...hotspots(events, "folders", 9)]) {
      expect(events.filter((event) => touches(event, place))).toHaveLength(commits);
    }
  });

  it("times merges, and first reviews by a person other than the author", () => {
    const { range } = insightRange("30d", NOW, null);
    const flow = pullFlow(github, range, false);
    expect(flow).toMatchObject({ merged: 2, toMerge: (DAY + HOUR / 2) / 2, toReview: 6 * HOUR, reviewed: 1 });
    expect(flow.steps).toEqual([1, 0, 0, 1, 0, 0]);
    expect(pullFlow(github, { from: 0, to: 1 }, false)).toMatchObject({ merged: 0, toMerge: null, toReview: null });
    expect(median([5, 1, 3])).toBe(3);
  });

  it("lists the pull requests open the longest, those of bots only when asked", () => {
    expect(oldestOpen(github, false, 5).map(({ number }) => number)).toEqual([2]);
    expect(oldestOpen(github, true, 1).map(({ number }) => number)).toEqual([1]);
  });

  it("places commits on the calendar by day and on the grid by the author's clock", () => {
    const { events } = buildInsights(
      { ...history, commits: [{ ...history.commits[0], date: "2026-03-01T23:30:00-08:00" } as never] },
      null,
      counted,
    );
    // Sunday 23:00 where it was written, whatever this machine's zone
    expect(weekHours(events)[6]?.[23]).toBe(1);
    const weeks = calendarWeeks(events, NOW);
    expect(weeks).toHaveLength(53);
    expect(weeks.slice(0, -1).every((week) => week.length === 7)).toBe(true);
    // up to today, a Wednesday
    expect(weeks.at(-1)).toHaveLength(3);
    expect(weeks.flat().reduce((sum, { count }) => sum + count, 0)).toBe(1);
  });
});

describe("reading history from a clone", () => {
  let repo: string;
  const run = (args: string[], date = "2026-03-01T10:00:00+01:00", author = "Ada") =>
    execFileSync(
      "git",
      [
        "-c",
        `user.name=${author}`,
        "-c",
        "user.email=ada@x",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "tag.gpgsign=false",
        ...args,
      ],
      { cwd: repo, stdio: "pipe", env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } },
    );
  beforeAll(() => {
    repo = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-")));
    run(["init", "-q", "-b", "main"]);
    mkdirSync(path.join(repo, "src"));
    writeFileSync(path.join(repo, "src", "old name.ts"), "one\ntwo\nthree\nfour\n");
    writeFileSync(path.join(repo, "logo.bin"), Buffer.from([0, 1, 2, 0]));
    run(["add", "."]);
    run(["commit", "-qm", "First"]);
    run(["tag", "v1"]);
    renameSync(path.join(repo, "src", "old name.ts"), path.join(repo, "src", "new\tname.ts"));
    writeFileSync(path.join(repo, "src", "new\tname.ts"), "one\ntwo\nthree\nfour\nfive\n");
    run(["add", "-A"]);
    run(["commit", "-qm", "Rename: a\ttab"], "2026-03-02T10:00:00+01:00", "Bo");
    run(["switch", "-qc", "side"]);
    run(["commit", "-qm", "Empty", "--allow-empty"], "2026-03-03T10:00:00+01:00");
    run(["switch", "-q", "main"]);
    run(["merge", "-q", "--no-ff", "-m", "Merge side", "side"], "2026-03-04T10:00:00+01:00");
  }, 30_000);
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it("reads commits with their files, without merges, and the tags", async () => {
    const read = await readHistory(repo, "main");
    expect(read.commits.map(({ subject }) => subject)).toEqual(["Empty", "Rename: a\ttab", "First"]);
    const files = read.commits.map((commit) => commit.files.map(([file, ...lines]) => [read.paths[file], ...lines]));
    expect(files[0]).toEqual([]);
    expect(files[2]).toEqual([
      ["logo.bin", 0, 0],
      ["src/old name.ts", 4, 0],
    ]);
    // a rename is one file, under its new name
    expect(files[1]).toHaveLength(1);
    expect(files[1]?.[0]?.slice(1)).toEqual([1, 0]);
    expect(read.authors.map(({ name }) => name)).toEqual(["Ada", "Bo"]);
    expect(read.commits[2]?.date).toBe("2026-03-01T10:00:00+01:00");
    expect(read.releases.map(({ tag }) => tag)).toEqual(["v1"]);
    expect(read.completeSince).toBeNull();
    expect(read.lines).toBe(true);
  });

  it("says from when on it is complete when there are more commits than it reads", async () => {
    const read = await readHistory(repo, "main", 2);
    expect(read.commits).toHaveLength(2);
    expect(Date.parse(read.completeSince ?? "")).toBe(Date.parse("2026-03-02T10:00:00+01:00"));
  });

  it("goes by when a commit was made, not written, to say from when on it is complete", async () => {
    const cut = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-")));
    const commit = (subject: string, written: string, made: string) =>
      execFileSync(
        "git",
        ["-c", "user.name=Ada", "-c", "user.email=a@x", "commit", "-qm", subject, "--allow-empty", "--no-gpg-sign"],
        { cwd: cut, env: { ...process.env, GIT_AUTHOR_DATE: written, GIT_COMMITTER_DATE: made } },
      );
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: cut });
    commit("Not read", "2023-01-01T10:00:00Z", "2023-01-01T10:00:00Z");
    commit("Old work, rebased", "2018-01-01T10:00:00Z", "2024-01-01T10:00:00Z");
    commit("Newest", "2025-01-01T10:00:00Z", "2025-01-01T10:00:00Z");
    const read = await readHistory(cut, "main", 2);
    expect(read.commits.map(({ subject }) => subject)).toEqual(["Newest", "Old work, rebased"]);
    expect(Date.parse(read.completeSince ?? "")).toBe(Date.parse("2024-01-01T10:00:00Z"));
    rmSync(cut, { recursive: true, force: true });
  });

  it("does not count the whole tree as added by the oldest commit of a shallow clone", async () => {
    const shallow = `${repo}-shallow`;
    // the merge, and the ends of both branches it joins
    execFileSync("git", ["clone", "-q", "--depth", "2", `file://${repo}`, shallow], { stdio: "pipe" });
    const read = await readHistory(shallow, "main");
    expect(read.commits.map(({ subject, files }) => [subject, files.length])).toEqual([
      ["Empty", 0],
      ["Rename: a\ttab", 0],
    ]);
    // the branch that ends last has nothing before the 3rd
    expect(Date.parse(read.completeSince ?? "")).toBe(Date.parse("2026-03-03T10:00:00+01:00"));
    rmSync(shallow, { recursive: true, force: true });
  });

  it("reads a partial clone without its files, and downloads nothing", async () => {
    const partial = `${repo}-partial`;
    run(["config", "uploadpack.allowFilter", "true"]);
    execFileSync("git", ["clone", "-q", "--no-checkout", "--filter=blob:none", `file://${repo}`, partial], {
      stdio: "pipe",
    });
    const lacking = () =>
      execFileSync("git", ["rev-list", "--objects", "--all", "--missing=print"], { cwd: partial, encoding: "utf8" })
        .split("\n")
        .filter((line) => line.startsWith("?")).length;
    const before = lacking();
    expect(before).toBeGreaterThan(0);
    const read = await readHistory(partial, "main");
    expect(read).toMatchObject({ lines: false, paths: [], completeSince: null });
    expect(read.commits.map(({ subject }) => subject)).toEqual(["Empty", "Rename: a\ttab", "First"]);
    expect(lacking()).toBe(before);
    rmSync(partial, { recursive: true, force: true });
  });

  it("reads a repo without commits as empty", async () => {
    const empty = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-")));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: empty });
    expect((await readHistory(empty, null)).commits).toEqual([]);
    rmSync(empty, { recursive: true, force: true });
    expect(parseHistory("")).toEqual({ authors: [], paths: [], commits: [] });
  });
});

describe("reading history from GitHub", () => {
  const actor = (login: string, type = "User") => ({
    __typename: type,
    login,
    avatarUrl: `https://a.example/${login}`,
  });
  const comment = (at: number, extra: object = {}) => ({
    created_at: iso(at),
    html_url: "https://github.com/org/app/pull/5#issuecomment-1",
    issue_url: "https://api.github.com/repos/org/app/issues/5",
    user: { login: "bo-dev", type: "User", avatar_url: "https://a.example/bo" },
    ...extra,
  });
  /** Answer the queries of one read; `pages` is how many pages of pull requests there are. */
  const stub = (pages: number, comments: object[] = [], conversationStatus = 200) => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { body?: string }) => {
      const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
      if (!init?.body) {
        asked.push(url);
        if (url.includes("/issues/comments") && conversationStatus !== 200) {
          return new Response("{}", { status: conversationStatus });
        }
        return answer(url.includes("/issues/comments") && url.includes("page=1&") ? comments : []);
      }
      const { query, variables } = JSON.parse(init.body) as { query: string; variables: { after?: string | null } };
      if (query.includes("InsightOpen")) {
        const node = { number: 1, title: "Old", isDraft: true, createdAt: iso(NOW - 900 * DAY), author: null };
        return answer({ data: { repository: { pullRequests: { nodes: [node] } } } });
      }
      if (query.includes("list: issues")) {
        return answer({ data: { repository: { list: { pageInfo: { hasNextPage: false }, nodes: [] } } } });
      }
      const page = Number(variables.after ?? 0);
      asked.push(`pulls ${page}`);
      const node = {
        ...pull(100 - page, NOW - page * 10 * DAY),
        updatedAt: iso(NOW - page * 10 * DAY),
        author: actor("renovate", "Bot"),
        reviews: {
          nodes: [
            { submittedAt: null, author: actor("bo-dev") },
            { submittedAt: iso(NOW), author: actor("bo-dev") },
          ],
        },
      };
      const pageInfo = { hasNextPage: page + 1 < pages, endCursor: String(page + 1) };
      return answer({ data: { repository: { list: { pageInfo, nodes: [node] } } } });
    });
    return asked;
  };

  it("reads pull requests until the period is covered, and names bots as REST does", async () => {
    const asked = stub(9, [comment(NOW), comment(NOW, { html_url: "https://github.com/org/app/issues/5#c" })]);
    const read = await readGitHubHistory("org/app", NOW - 25 * DAY, null);
    expect(asked.filter((entry) => entry.startsWith("pulls"))).toEqual(["pulls 0", "pulls 1", "pulls 2", "pulls 3"]);
    expect(asked.filter((entry) => entry.includes("/comments")).every((entry) => entry.includes("&since="))).toBe(true);
    expect(read.completeSince).toEqual({ pulls: null, issues: null, comments: null });
    expect(read.pulls[0]?.author).toBe("renovate[bot]");
    // a review not handed in is nobody's business
    expect(read.pulls[0]?.reviews).toHaveLength(1);
    expect(read.accounts["renovate[bot]"]?.bot).toBe(true);
    // open for years and touched by nobody, so in no page read for the period
    expect(read.open).toEqual([
      { number: 1, title: "Old", author: "ghost", isDraft: true, createdAt: iso(NOW - 900 * DAY) },
    ]);
    expect(read.comments.map(({ on, number }) => [on, number])).toEqual([
      ["pull", 5],
      ["issue", 5],
    ]);
  });

  it("takes a repo without a list of conversation comments as having none, but not a failed read", async () => {
    stub(1, [], 404);
    const read = await readGitHubHistory("org/no-issues", NOW - 25 * DAY, null);
    expect(read).toMatchObject({ comments: [], completeSince: { comments: null } });
    stub(1, [], 500);
    await expect(readGitHubHistory("org/broken", NOW - 25 * DAY, null)).rejects.toThrow("GitHub responded 500");
  });

  it("says from when on it is complete when there are too many pages", async () => {
    stub(1000);
    const read = await readGitHubHistory("org/app", Number.NEGATIVE_INFINITY, null);
    expect(read.pulls).toHaveLength(20);
    expect(read.completeSince.pulls).toBe(iso(NOW - 190 * DAY));
  });

  it("reuses an answer that reaches back far enough, until it is old or forgotten", async () => {
    const asked = stub(1);
    const reads = () => asked.filter((entry) => entry === "pulls 0").length;
    await recentGitHubHistory("Org/Reuse", NOW - 60 * DAY, null, 0);
    await recentGitHubHistory("org/reuse", NOW - 30 * DAY, null, 1);
    expect(reads()).toBe(1);
    await recentGitHubHistory("org/reuse", NOW - 90 * DAY, null, 2);
    expect(reads()).toBe(2);
    await recentGitHubHistory("org/reuse", NOW - 90 * DAY, null, 2 + INSIGHTS_REUSE_MS);
    expect(reads()).toBe(3);
    forgetGitHubHistory("Org/Reuse");
    await recentGitHubHistory("org/reuse", NOW - 90 * DAY, null, 3 + INSIGHTS_REUSE_MS);
    expect(reads()).toBe(4);
  });

  it("does not keep a failed read, nor count half an answer", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ data: { repository: null } }), { status: 200 }));
    await expect(recentGitHubHistory("org/fails", NOW, null, 0)).rejects.toThrow();
    stub(1);
    await expect(recentGitHubHistory("org/fails", NOW, null, 1)).resolves.toMatchObject({ issues: [] });
  });
});

describe("Insights tab", () => {
  const remote = { slug: "org/app" } as RemoteRepo;
  const local = { path: "/code/app" } as LocalRepo;
  const render = (
    params: RepoParams = {},
    half: {
      local?: LocalRepo | null;
      remote?: RemoteRepo | null;
      github?: GitHubHistory;
      history?: CommitHistory;
    } = {},
  ) => {
    vi.stubGlobal("location", { hash: "" });
    const client = new QueryClient();
    client.setQueryData(["insights", "org/app", "commits"], half.history ?? history);
    const today = new Date(NOW).setHours(0, 0, 0, 0);
    for (const period of ["30d", "90d", "all"] as const) {
      const { range, previous } = insightRange(period, today, null);
      client.setQueryData(["insights", "org/app", "github", (previous ?? range).from], half.github ?? github);
    }
    const props = {
      repoKey: "org/app",
      local: half.local === undefined ? local : half.local,
      remote: half.remote === undefined ? remote : half.remote,
      params,
      now: NOW,
    };
    return renderToString(createElement(QueryClientProvider, { client }, createElement(InsightsTab, props))).replaceAll(
      "<!-- -->",
      "",
    );
  };

  it("shows the numbers of the period, the flow, the hotspots and the people", () => {
    const html = render({ period: "30d" });
    for (const text of ["Since v1.0.0", "Forgotten work", "Median time to merge", "a.ts", "Ada", "Commits by hour"]) {
      expect(html).toContain(text);
    }
    // what is left out is said
    expect(html).toContain("600 changed lines in lock files and generated files are left out");
    expect(html).toContain("Bots left out: renovate[bot]");
    expect(render({ period: "30d", bots: "1", generated: "1" })).not.toMatch(/are left out|Bots left out/);
  });

  it("plots 90 days by day, and the smaller plots of people by week", () => {
    const html = render({ period: "90d" });
    expect(html.match(/data-cell/g)?.length).toBeGreaterThanOrEqual(90);
    expect(html).toContain("Commits per day");
    expect(html).toContain("Commits over 13 steps");
    expect(render({ period: "30d" })).toContain("Commits over 30 steps");
  });

  it("compares with the period before only when all of it was read", () => {
    expect(render({ period: "30d" })).toContain("up from 1");
    const cut = { ...github, completeSince: { pulls: iso(NOW - 20 * DAY), issues: null, comments: null } };
    const html = render({ period: "30d" }, { github: cut });
    expect(html).toContain("Not counted, as there is too much to read: Pull requests before");
  });

  it("shows only the GitHub half without a clone, and only the git half without GitHub", () => {
    const online = render({}, { local: null });
    expect(online).toContain("need a clone on this machine");
    expect(online).toContain("Pull request flow");
    expect(online).not.toContain("Hotspots</h2>");
    expect(online).not.toContain("Commits by hour");
    const offline = render({}, { remote: null });
    expect(offline).toContain("Hotspots</h2>");
    expect(offline).not.toContain("Pull request flow");
  });

  it("shows commits but no lines for a partial clone, and says why", () => {
    const partial = { ...history, lines: false, paths: [], commits: history.commits.map((c) => ({ ...c, files: [] })) };
    const html = render({ period: "30d", metric: "lines" }, { history: partial });
    expect(html).toContain("need a full clone");
    expect(html).toContain("Commits by hour");
    expect(html).not.toMatch(/Hotspots<\/h2>|Generated files<|\+0/);
    expect(render({ period: "30d" })).not.toContain("need a full clone");
  });

  it("shows a repo with thousands of people over many years", () => {
    const authors = Array.from({ length: 3000 }, (_, index) => ({ name: `P${index}`, email: `p${index}@x` }));
    const commits = authors.map((_, author) => ({
      sha: `s${author}`,
      subject: "Work",
      date: iso(NOW - author * DAY),
      author,
      files: [],
    }));
    const html = render({ period: "all" }, { history: { ...history, authors, commits } });
    expect(html).toContain("Show all 300");
  });

  it("words lengths of time and steps of a heat map", () => {
    expect([span(20_000), span(HOUR * 5), span(DAY * 3.25)]).toEqual(["1 min", "5 h", "3.3 days"]);
    const level = heatLevel([0, 1, 2, 3, 4, 100]);
    expect([level(0), level(1), level(100)]).toEqual([0, 1, 4]);
  });

  it("keeps numbers and lists the same", () => {
    const { events } = withoutBots(buildInsights(history, github, counted));
    const { range } = insightRange("30d", NOW, null);
    const buckets = insightBuckets(range, "day");
    const commits = within(events, range).filter(({ kind }) => kind === "commit");
    expect(perBucket(commits, buckets).reduce((sum, value) => sum + value, 0)).toBe(commits.length);
    expect(commits).toHaveLength(2);
  });
});

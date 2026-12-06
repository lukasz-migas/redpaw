import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { myCommits, myGitHubActivity, standupMaterial, validRange } from "../src/server/activity.ts";
import { Cache } from "../src/server/config.ts";
import { activityMarkdown, groupActivity, presetRange } from "../src/shared/activity.ts";
import type { ActivityItem, LocalRepo } from "../src/shared/types.ts";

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

  it("turns presets into local date ranges with weeks from Monday", () => {
    expect(presetRange("today", today)).toEqual({ from: "2026-03-04", to: "2026-03-04" });
    expect(presetRange("yesterday", today)).toEqual({ from: "2026-03-03", to: "2026-03-03" });
    expect(presetRange("week", today)).toEqual({ from: "2026-03-02", to: "2026-03-04" });
    expect(presetRange("last-week", today)).toEqual({ from: "2026-02-23", to: "2026-03-01" });
    // a Sunday still belongs to the week that started on Monday
    expect(presetRange("week", new Date(2026, 2, 8))).toEqual({ from: "2026-03-02", to: "2026-03-08" });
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
    origin: null,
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
});

describe("myGitHubActivity", () => {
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
    expect(queries).toContain("is:pr author:me merged:2026-03-02..2026-03-04");
    expect(queries).toContain("is:pr reviewed-by:me -author:me updated:2026-03-02..2026-03-04");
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

/**
 * What the user did in a date range, across every repo: their commits from the local clones (all
 * branches, by the git email each clone uses) and their pull requests, reviews and issues from the
 * GitHub search API. Read only.
 */

import { localDate } from "../shared/activity.ts";
import { localKey } from "../shared/board.ts";
import type { ActivityItem, LocalRepo } from "../shared/types.ts";
import { parseShortstat } from "./commits.ts";
import type { Cache } from "./config.ts";
import { git } from "./git.ts";
import { restGet } from "./github.ts";

/** Commits read per clone, at most. */
const MAX_COMMITS = 500;
/** The widest range asked for at once. */
export const MAX_ACTIVITY_DAYS = 62;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Separators git puts between fields and between records; they never occur in names or subjects. */
const FIELD = "\x1f";
const RECORD = "\x1e";

/** True when `from` and `to` are dates (YYYY-MM-DD), in order, at most MAX_ACTIVITY_DAYS apart. */
export function validRange(from: unknown, to: unknown): boolean {
  if (typeof from !== "string" || typeof to !== "string" || !DATE.test(from) || !DATE.test(to)) return false;
  const days = (Date.parse(to) - Date.parse(from)) / 86_400_000;
  return Number.isFinite(days) && days >= 0 && days < MAX_ACTIVITY_DAYS;
}

/**
 * The user's commits in one clone, from the first moment of `from` to the last of `to`, local time,
 * with the lines each added and deleted and whether a remote-tracking branch has it (pushed).
 */
export async function myCommits(repo: LocalRepo, from: string, to: string): Promise<ActivityItem[]> {
  const email = (await git(repo.path, ["config", "user.email"]).catch(() => "")).trim();
  if (!email) return [];
  const filters = [
    "--no-merges",
    "--fixed-strings",
    "--regexp-ignore-case",
    `--author=<${email}>`,
    `--since=${from} 00:00:00`,
    `--until=${to} 23:59:59`,
    `--max-count=${MAX_COMMITS}`,
  ];
  const [out, pushed] = await Promise.all([
    // not "--all", which also walks the stash, whose commits are on no branch
    git(repo.path, ["log", "--branches", "--remotes", ...filters, "--shortstat", "--format=%x1e%H%x1f%aI%x1f%s"]).catch(
      () => "",
    ),
    git(repo.path, ["log", "--remotes", ...filters, "--format=%H"])
      .then((shas) => new Set(shas.split("\n").filter(Boolean)))
      .catch(() => new Set<string>()),
  ]);
  return out
    .split(RECORD)
    .filter((record) => record.trim() !== "")
    .map((record): ActivityItem => {
      // the fields fill the first line; the stat line, if the commit changed anything, follows
      const newline = record.indexOf("\n");
      const line = newline === -1 ? record : record.slice(0, newline);
      const [sha = "", date = "", subject = ""] = line.split(FIELD);
      const { additions, deletions } = parseShortstat(newline === -1 ? "" : record.slice(newline));
      return {
        kind: "commit",
        repo: repo.slug ?? repo.name,
        title: subject,
        date,
        url: null,
        number: null,
        sha,
        key: localKey(repo),
        additions,
        deletions,
        pushed: pushed.has(sha),
      };
    });
}

/** Commits of every clone, each commit once even when two clones have it. */
export async function allMyCommits(repos: LocalRepo[], from: string, to: string): Promise<ActivityItem[]> {
  const seen = new Set<string>();
  const commits = (await Promise.all(repos.map((repo) => myCommits(repo, from, to)))).flat();
  return commits.filter((commit) => !seen.has(commit.sha ?? "") && seen.add(commit.sha ?? ""));
}

type SearchItem = {
  title: string;
  number: number;
  html_url: string;
  repository_url: string;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  pull_request?: { merged_at: string | null };
};

/** Results GitHub returns per search page, and how many pages one search reads (a longer range can have more than 100). */
const SEARCH_PAGE = 100;
const MAX_SEARCH_PAGES = 5;

/** The GitHub searches behind each kind, and which date of a result counts. */
function searches(viewer: string, range: string) {
  return [
    { kind: "pull-opened", q: `is:pr author:${viewer} created:${range}`, date: (item: SearchItem) => item.created_at },
    {
      kind: "pull-merged",
      q: `is:pr author:${viewer} merged:${range}`,
      date: (item: SearchItem) => item.pull_request?.merged_at ?? item.updated_at,
    },
    // GitHub cannot search by review date; a review shows when the pull request was last updated
    {
      kind: "review",
      q: `is:pr reviewed-by:${viewer} -author:${viewer} updated:${range}`,
      date: (item: SearchItem) => item.updated_at,
    },
    {
      kind: "issue-opened",
      q: `is:issue author:${viewer} created:${range}`,
      date: (item: SearchItem) => item.created_at,
    },
    {
      kind: "issue-closed",
      q: `is:issue involves:${viewer} closed:${range}`,
      date: (item: SearchItem) => item.closed_at ?? item.updated_at,
    },
  ] as const;
}

/**
 * A moment of a local day as GitHub's search takes it, with this machine's offset from UTC on that
 * day, such as `2026-03-02T00:00:00+01:00`. A bare date would be a UTC day.
 */
export function searchBound(day: string, time: "00:00:00" | "23:59:59"): string {
  const minutes = -new Date(`${day}T${time}`).getTimezoneOffset();
  const pad = (value: number) => String(Math.floor(value)).padStart(2, "0");
  const sign = minutes < 0 ? "-" : "+";
  return `${day}T${time}${sign}${pad(Math.abs(minutes) / 60)}:${pad(Math.abs(minutes) % 60)}`;
}

/**
 * The user's pull requests, reviews and issues in the range, from the GitHub search API. The range
 * is local days, as for commits, so an item is found for the day the activity tab groups it under.
 */
export async function myGitHubActivity(
  cache: Cache,
  viewer: string,
  from: string,
  to: string,
): Promise<ActivityItem[]> {
  const items: ActivityItem[] = [];
  // one after another, as searches are sent anyway, so a failure stops the rest
  for (const search of searches(viewer, `${searchBound(from, "00:00:00")}..${searchBound(to, "23:59:59")}`)) {
    const found: SearchItem[] = [];
    for (let page = 1; page <= MAX_SEARCH_PAGES; page++) {
      const body = await restGet(
        cache,
        `/search/issues?per_page=${SEARCH_PAGE}&page=${page}&q=${encodeURIComponent(search.q)}`,
      );
      const results = (body?.items ?? []) as SearchItem[];
      found.push(...results);
      if (results.length < SEARCH_PAGE) break;
    }
    for (const item of found) {
      items.push({
        kind: search.kind,
        repo: item.repository_url.replace(/^https:\/\/api\.github\.com\/repos\//, ""),
        title: item.title,
        date: search.date(item),
        url: item.html_url,
        number: item.number,
        sha: null,
        key: null,
      });
    }
  }
  return items;
}

/** How long the GitHub searches of a range are reused; switching ranges would soon use up the search limit (30 a minute). */
export const SEARCH_REUSE_MS = 120_000;

const recentSearches = new Map<string, { at: number; items: Promise<ActivityItem[]> }>();

/**
 * myGitHubActivity, reused for SEARCH_REUSE_MS per viewer and range, so going back to a range asks
 * GitHub again only after that. A failed search is not kept, so the next call tries again.
 */
export function recentGitHubActivity(
  cache: Cache,
  viewer: string,
  from: string,
  to: string,
  now = Date.now(),
): Promise<ActivityItem[]> {
  for (const [key, entry] of recentSearches) if (now - entry.at >= SEARCH_REUSE_MS) recentSearches.delete(key);
  const key = `${viewer}:${from}:${to}`;
  const recent = recentSearches.get(key);
  if (recent) return recent.items;
  const items = myGitHubActivity(cache, viewer, from, to);
  recentSearches.set(key, { at: now, items });
  items.catch(() => recentSearches.delete(key));
  return items;
}

/** Newest first, by the moment each happened: commits carry a local offset, GitHub items are in UTC. */
export function byDate(items: ActivityItem[]): ActivityItem[] {
  return [...items].sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
}

/**
 * The timeline as plain lines, oldest first and dated by local day, for an AI standup. `since` (ms)
 * is where the window starts when that is mid-day.
 */
export function standupMaterial(items: ActivityItem[], from: string, to: string, since: number | null = null): string {
  const lines = [...items].reverse().map((item) => {
    const ref = item.number ? `#${item.number}` : (item.sha?.slice(0, 7) ?? "");
    return `${localDate(new Date(item.date))} ${item.kind} ${item.repo} ${ref}: ${item.title}`;
  });
  const start = since === null ? from : `${localDate(new Date(since))} ${new Date(since).toTimeString().slice(0, 5)}`;
  return [`Activity from ${start} to ${to}:`, ...lines].join("\n");
}

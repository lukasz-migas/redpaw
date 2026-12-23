/**
 * The numbers of a repo's Insights tab: its commits, read from the clone, and its pull requests,
 * issues and comments, read from GitHub, joined into one list of events that every card, plot and
 * list of the tab counts from. So a number and the list behind it can never disagree.
 */

import { localDate } from "./activity.ts";
import { generatedKind } from "./files.ts";

export const INSIGHT_PERIODS = ["30d", "90d", "1y", "all", "release"] as const;
export type InsightPeriod = (typeof INSIGHT_PERIODS)[number];

const PERIOD_DAYS = { "30d": 30, "90d": 90, "1y": 365 } as const;

/** Commits of the default branch as last fetched, merges left out, newest first. */
export interface CommitHistory {
  /** The default branch's name; null when it is not known and HEAD was read. */
  branch: string | null;
  /** Commit authors, after the clone's .mailmap; a commit names its author by index. */
  authors: { name: string; email: string }[];
  /** Every path the commits changed; a commit names its files by index. */
  paths: string[];
  commits: {
    sha: string;
    subject: string;
    /** When it was written, with the author's own offset from UTC. */
    date: string;
    author: number;
    /**
     * Path, lines added and lines deleted of each file; a binary file counts no lines. Empty for the
     * oldest commits of a shallow clone, which lacks what they changed.
     */
    files: [path: number, additions: number, deletions: number][];
  }[];
  /** Whether the files of the commits were read; a partial clone lacks what that takes. */
  lines: boolean;
  /** Tags on the branch, newest first. */
  releases: { tag: string; date: string }[];
  /** The moment from which no commit is missing, when older ones were not read or are not there (shallow); else null. */
  completeSince: string | null;
}

/** Someone on GitHub, by login; an app's login ends in "[bot]". */
export interface InsightAccount {
  login: string;
  avatar: string | null;
  bot: boolean;
}

export interface InsightPull {
  number: number;
  title: string;
  author: string;
  isDraft: boolean;
  createdAt: string;
  closedAt: string | null;
  mergedAt: string | null;
  /** Reviews handed in, oldest first. */
  reviews: { author: string; at: string }[];
}

export interface InsightIssue {
  number: number;
  title: string;
  author: string;
  createdAt: string;
  closedAt: string | null;
}

export interface InsightComment {
  /** The issue or pull request it is on. */
  number: number;
  /** A line of a diff ("review"), or the conversation of a pull request or an issue. */
  on: "issue" | "pull" | "review";
  author: string;
  at: string;
}

/** What GitHub knows of a repo's work, from a moment on. */
export interface GitHubHistory {
  /** The pull requests open the longest, oldest first, however long ago anyone touched them. */
  open: Pick<InsightPull, "number" | "title" | "author" | "isDraft" | "createdAt">[];
  pulls: InsightPull[];
  issues: InsightIssue[];
  comments: InsightComment[];
  /** The people named above, and the authors of commits, by lower-cased login. */
  accounts: Record<string, InsightAccount>;
  /** The login behind the email of a commit author, by lower-cased email. */
  logins: Record<string, string>;
  /** For each part GitHub has more of than was read, the moment from which nothing is missing. */
  completeSince: { pulls: string | null; issues: string | null; comments: string | null };
}

export const INSIGHT_KINDS = [
  "commit",
  "pull-opened",
  "pull-merged",
  "pull-closed",
  "issue-opened",
  "issue-closed",
  "comment",
  "review-comment",
  "review",
] as const;
export type InsightKind = (typeof INSIGHT_KINDS)[number];

/** One thing that happened in the repo. */
export interface InsightEvent {
  kind: InsightKind;
  /** When, in ms. */
  at: number;
  /** Key of the person: who did it, or for an issue or pull request that closed or merged, its author. */
  who: string;
  title: string;
  sha: string | null;
  number: number | null;
  /** Whether `number` is a pull request. */
  pull: boolean;
  additions: number;
  deletions: number;
  /** Files of a commit with the lines changed in each. */
  files: { path: string; lines: number }[];
  /** The author's own weekday (0 is Monday) and hour, for a commit. */
  clock: { day: number; hour: number } | null;
}

/** Someone who worked on the repo. */
export interface InsightPerson {
  key: string;
  name: string;
  login: string | null;
  avatar: string | null;
  bot: boolean;
}

export interface Insights {
  /** Oldest first. */
  events: InsightEvent[];
  people: Map<string, InsightPerson>;
  /** Lines in lock files and generated files, per commit time and author, that `events` leaves out. */
  generated: { at: number; who: string; lines: number }[];
}

/** From `from` up to, not including, `to`, in ms. */
export interface InsightRange {
  from: number;
  to: number;
}

const DAY = 86_400_000;

/** Midnight, local time, `days` days after the day `at` falls on. */
function midnight(at: number, days = 0): number {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days).getTime();
}

/**
 * The moments a period covers, up to the end of today, and the stretch of the same length before it
 * to compare with. "all" has no start and nothing before it; so has "release" without a tag.
 */
export function insightRange(
  period: InsightPeriod,
  now: number,
  releasedAt: string | null,
): { range: InsightRange; previous: InsightRange | null } {
  const to = midnight(now, 1);
  if (period === "all" || (period === "release" && releasedAt === null)) {
    return { range: { from: Number.NEGATIVE_INFINITY, to }, previous: null };
  }
  if (period === "release") {
    const from = Date.parse(releasedAt as string);
    return { range: { from, to }, previous: { from: from - (to - from), to: from } };
  }
  const days = PERIOD_DAYS[period as keyof typeof PERIOD_DAYS];
  const from = midnight(now, 1 - days);
  return { range: { from, to }, previous: { from: midnight(now, 1 - 2 * days), to: from } };
}

/** Accounts that are bots though GitHub or the name of the commit author does not say so. */
const BOT_NAMES = new Set(["dependabot", "renovate", "renovate-bot", "github-actions", "imgbotapp", "pre-commit-ci"]);

/** Whether a login or a commit author's name is a bot's. */
export function isBotName(name: string): boolean {
  return /\[bot\]$/i.test(name) || BOT_NAMES.has(name.toLowerCase());
}

/** The login in the address GitHub gives people who hide their email, or null for any other address. */
function noreplyLogin(email: string): string | null {
  return /^(?:\d+\+)?([^@+]+)@users\.noreply\.github\.com$/i.exec(email)?.[1] ?? null;
}

/**
 * The weekday (0 is Monday) and hour an ISO date shows, by the clock of whoever wrote it, not this
 * machine's.
 */
function authorClock(date: string): { day: number; hour: number } {
  const day = new Date(`${date.slice(0, 10)}T00:00:00Z`).getUTCDay();
  return { day: (day + 6) % 7, hour: Number(date.slice(11, 13)) };
}

/**
 * Join what the clone and GitHub know into events and people. Either half can be missing. Commits
 * are matched to GitHub accounts by email, then by a name another of the person's emails uses.
 * Lines in lock files and generated files count only with `generated`.
 */
export function buildInsights(
  history: CommitHistory | null,
  github: GitHubHistory | null,
  { generated }: { generated: boolean },
): Insights {
  const people = new Map<string, InsightPerson>();
  const account = (login: string): string => {
    const key = login.toLowerCase();
    if (!people.has(key)) {
      const known = github?.accounts[key];
      people.set(key, {
        key,
        name: known?.login ?? login,
        login: known?.login ?? login,
        avatar: known?.avatar ?? null,
        bot: known?.bot || isBotName(login),
      });
    }
    return key;
  };

  const authors = history?.authors ?? [];
  const logins = authors.map(({ email }) => github?.logins[email.toLowerCase()] ?? noreplyLogin(email));
  const loginOfName = new Map<string, string>();
  authors.forEach(({ name }, index) => {
    const login = logins[index];
    if (login) loginOfName.set(name.toLowerCase(), login);
  });
  const authorKeys = authors.map(({ name }, index) => {
    const login = logins[index] ?? loginOfName.get(name.toLowerCase());
    if (login) {
      const key = account(login);
      const person = people.get(key) as InsightPerson;
      // the name people sign commits with says more than their login
      if (!person.bot && person.name === person.login) person.name = name;
      return key;
    }
    // a "/" is in no login, so a name can never be taken for one
    const key = `name/${name.toLowerCase()}`;
    if (!people.has(key)) people.set(key, { key, name, login: null, avatar: null, bot: isBotName(name) });
    return key;
  });

  const events: InsightEvent[] = [];
  const left: Insights["generated"] = [];
  const tooled = (history?.paths ?? []).map((path) => generatedKind(path) !== null);
  for (const commit of history?.commits ?? []) {
    const at = Date.parse(commit.date);
    const who = authorKeys[commit.author] ?? "";
    let [additions, deletions, hidden] = [0, 0, 0];
    const files: InsightEvent["files"] = [];
    for (const [path, added, deleted] of commit.files) {
      if (tooled[path] && !generated) {
        hidden += added + deleted;
        continue;
      }
      additions += added;
      deletions += deleted;
      files.push({ path: history?.paths[path] ?? "", lines: added + deleted });
    }
    if (hidden > 0) left.push({ at, who, lines: hidden });
    events.push({
      kind: "commit",
      at,
      who,
      title: commit.subject,
      sha: commit.sha,
      number: null,
      pull: false,
      additions,
      deletions,
      files,
      clock: authorClock(commit.date),
    });
  }

  const titles = new Map<number, string>();
  const add = (kind: InsightKind, date: string | null, login: string, number: number, pull: boolean) => {
    if (!date) return;
    events.push({
      kind,
      at: Date.parse(date),
      who: account(login),
      title: titles.get(number) ?? "",
      sha: null,
      number,
      pull,
      additions: 0,
      deletions: 0,
      files: [],
      clock: null,
    });
  };
  for (const { number, title } of [...(github?.pulls ?? []), ...(github?.issues ?? [])]) titles.set(number, title);
  for (const pull of github?.pulls ?? []) {
    add("pull-opened", pull.createdAt, pull.author, pull.number, true);
    if (pull.mergedAt) add("pull-merged", pull.mergedAt, pull.author, pull.number, true);
    else add("pull-closed", pull.closedAt, pull.author, pull.number, true);
    for (const review of pull.reviews) {
      // answering a comment on one's own pull request makes a review too
      if (review.author !== pull.author) add("review", review.at, review.author, pull.number, true);
    }
  }
  for (const issue of github?.issues ?? []) {
    add("issue-opened", issue.createdAt, issue.author, issue.number, false);
    add("issue-closed", issue.closedAt, issue.author, issue.number, false);
  }
  for (const comment of github?.comments ?? []) {
    const kind = comment.on === "review" ? "review-comment" : "comment";
    add(kind, comment.at, comment.author, comment.number, comment.on !== "issue");
  }
  events.sort((a, b) => a.at - b.at);
  return { events, people, generated: left };
}

/** The events of `insights` without those of bots. */
export function withoutBots({ events, people, generated }: Insights): Insights {
  const human = ({ who }: { who: string }) => !people.get(who)?.bot;
  return { events: events.filter(human), people, generated: generated.filter(human) };
}

/** Those of `items` in the range. */
export function within<T extends { at: number }>(items: T[], range: InsightRange): T[] {
  return items.filter(({ at }) => at >= range.from && at < range.to);
}

export type InsightUnit = "day" | "week" | "month" | "quarter";

/**
 * The step a plot of `range` counts by: days to about four months, weeks to two years, then months.
 * A `narrow` plot, as on a phone, has room for a few dozen bars at most, so it takes bigger steps sooner.
 */
export function insightUnit({ from, to }: InsightRange, narrow = false): InsightUnit {
  const days = (to - from) / DAY;
  if (narrow) return days <= 45 ? "day" : days <= 200 ? "week" : days <= 1100 ? "month" : "quarter";
  return days <= 120 ? "day" : days <= 731 ? "week" : "month";
}

/**
 * `range` cut into steps, oldest first. Days and weeks are counted back from its end, so the last
 * step is whole (a week is any seven days) and the first may be cut short; months and quarters are
 * those of the calendar.
 */
export function insightBuckets(range: InsightRange, unit: InsightUnit): InsightRange[] {
  const buckets: InsightRange[] = [];
  let to = range.to;
  while (to > range.from) {
    const start = new Date(to);
    if (unit === "month" || unit === "quarter") {
      // the first of the month or quarter that `to` ends
      const last = new Date(to - 1);
      const month = last.getMonth();
      start.setTime(new Date(last.getFullYear(), unit === "month" ? month : month - (month % 3), 1).getTime());
    } else start.setDate(start.getDate() - (unit === "day" ? 1 : 7));
    const from = Math.max(start.getTime(), range.from);
    buckets.unshift({ from, to });
    to = from;
  }
  return buckets;
}

/**
 * `older` cut into the steps of `buckets`, the stretch after it, so each step faces one of the same
 * length. Cutting it by the calendar would not do that: it ends on another day of the month. The
 * steps move by the clock on the wall, so a day stays a day when the clocks change.
 */
export function bucketsBefore(buckets: InsightRange[], older: InsightRange): InsightRange[] {
  const wall = (at: number) => at - new Date(at).getTimezoneOffset() * 60_000;
  const length = wall(buckets.at(-1)?.to ?? older.to) - wall(older.to);
  const moved = (at: number) => {
    const date = new Date(at);
    return Math.max(date.setMilliseconds(date.getMilliseconds() - length), older.from);
  };
  return buckets.map(({ from, to }, index) => ({ from: index === 0 ? older.from : moved(from), to: moved(to) }));
}

/** The sum of `value` over the events in each bucket. The buckets are in order, without gaps. */
export function perBucket<T extends { at: number }>(
  items: T[],
  buckets: InsightRange[],
  value: (item: T) => number = () => 1,
): number[] {
  const sums = buckets.map(() => 0);
  for (const item of items) {
    const index = bucketAt(buckets, item.at);
    if (index !== -1) sums[index] = (sums[index] ?? 0) + value(item);
  }
  return sums;
}

/** The bucket a moment falls in, by halving, or -1. */
function bucketAt(buckets: InsightRange[], at: number): number {
  let [low, high] = [0, buckets.length - 1];
  while (low <= high) {
    const middle = (low + high) >> 1;
    const bucket = buckets[middle] as InsightRange;
    if (at < bucket.from) high = middle - 1;
    else if (at >= bucket.to) low = middle + 1;
    else return middle;
  }
  return -1;
}

/** What one person did in the range. */
export interface PersonStats {
  person: InsightPerson;
  counts: Record<InsightKind, number>;
  additions: number;
  deletions: number;
  /** What they did in each bucket: commits when any commit was read, else everything. */
  series: number[];
}

/** Kinds that are something the person of the event did: closing and merging can be anyone's. */
export const PERSON_KINDS: readonly InsightKind[] = INSIGHT_KINDS.filter(
  (kind) => kind !== "issue-closed" && kind !== "pull-closed",
);

/** What each person did, the one with most commits first, then most of everything else. */
export function peopleStats(
  events: InsightEvent[],
  people: Map<string, InsightPerson>,
  buckets: InsightRange[],
): PersonStats[] {
  const byCommits = events.some(({ kind }) => kind === "commit");
  const groups = new Map<string, InsightEvent[]>();
  for (const event of events) {
    if (!PERSON_KINDS.includes(event.kind)) continue;
    const group = groups.get(event.who);
    if (group) group.push(event);
    else groups.set(event.who, [event]);
  }
  const stats = [...groups].flatMap(([key, own]): PersonStats[] => {
    const person = people.get(key);
    if (!person) return [];
    const counts = countKinds(own);
    const { additions, deletions } = lineTotals(own);
    const series = perBucket(byCommits ? own.filter(({ kind }) => kind === "commit") : own, buckets);
    return [{ person, counts, additions, deletions, series }];
  });
  const total = ({ counts }: PersonStats) => Object.values(counts).reduce((sum, count) => sum + count, 0);
  return stats.sort(
    (a, b) => b.counts.commit - a.counts.commit || total(b) - total(a) || a.person.name.localeCompare(b.person.name),
  );
}

/** How many events of each kind there are. */
function countKinds(events: InsightEvent[]): Record<InsightKind, number> {
  const counts = Object.fromEntries(INSIGHT_KINDS.map((kind) => [kind, 0])) as Record<InsightKind, number>;
  for (const { kind } of events) counts[kind] += 1;
  return counts;
}

/** Lines added and deleted by the events. */
export function lineTotals(events: InsightEvent[]): { additions: number; deletions: number } {
  let [additions, deletions] = [0, 0];
  for (const event of events) {
    additions += event.additions;
    deletions += event.deletions;
  }
  return { additions, deletions };
}

/** The folder of a file with a "/" at its end; "/" for the root. */
export function folderOf(path: string): string {
  return path.slice(0, path.lastIndexOf("/") + 1) || "/";
}

/** Whether a commit changed `place`: a file, or a folder (ending in "/") by a file directly in it. */
export function touches(event: InsightEvent, place: string): boolean {
  return event.files.some(({ path }) => (place.endsWith("/") ? folderOf(path) === place : path === place));
}

/** A file or folder with the commits that changed it and the lines they changed. */
export interface Hotspot {
  place: string;
  commits: number;
  lines: number;
}

/** The files, or the folders that hold them, that most commits changed; at most `limit`. */
export function hotspots(events: InsightEvent[], by: "files" | "folders", limit: number): Hotspot[] {
  const places = new Map<string, Hotspot>();
  for (const event of events) {
    const seen = new Set<string>();
    for (const { path, lines } of event.files) {
      const place = by === "files" ? path : folderOf(path);
      const spot = places.get(place) ?? { place, commits: 0, lines: 0 };
      places.set(place, spot);
      spot.lines += lines;
      if (!seen.has(place)) spot.commits += 1;
      seen.add(place);
    }
  }
  return [...places.values()]
    .sort((a, b) => b.commits - a.commits || b.lines - a.lines || a.place.localeCompare(b.place))
    .slice(0, limit);
}

/** The middle of `values`, or null when there are none. */
export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  const upper = sorted[middle] as number;
  return sorted.length % 2 === 1 ? upper : ((sorted[middle - 1] as number) + upper) / 2;
}

/** The steps the time to merge is counted by: each up to this many ms, the last without an end. */
export const MERGE_STEPS = [
  { label: "under 1 h", below: 3_600_000 },
  { label: "1 to 4 h", below: 4 * 3_600_000 },
  { label: "4 to 24 h", below: DAY },
  { label: "1 to 3 days", below: 3 * DAY },
  { label: "3 to 7 days", below: 7 * DAY },
  { label: "over 7 days", below: Number.POSITIVE_INFINITY },
] as const;

/** Which of MERGE_STEPS a pull request took to merge, or -1 when it is not merged. */
export function mergeStep({ createdAt, mergedAt }: Pick<InsightPull, "createdAt" | "mergedAt">): number {
  if (!mergedAt) return -1;
  const wait = Date.parse(mergedAt) - Date.parse(createdAt);
  return MERGE_STEPS.findIndex(({ below }) => wait < below);
}

/** How pull requests merged in a range moved along. */
export interface PullFlow {
  merged: number;
  /** Median ms from opening to merging. */
  toMerge: number | null;
  /** Median ms from opening to the first review by a person other than the author. */
  toReview: number | null;
  /** How many of the merged ones had such a review. */
  reviewed: number;
  /** How many took as long as each of MERGE_STEPS. */
  steps: number[];
}

/** How the pull requests merged in `range` moved along, those of bots only with `bots`. */
export function pullFlow(github: GitHubHistory, range: InsightRange, bots: boolean): PullFlow {
  const isBot = botCheck(github);
  const merged = github.pulls.filter(({ mergedAt, author }) => {
    if (!mergedAt || (!bots && isBot(author))) return false;
    const at = Date.parse(mergedAt);
    return at >= range.from && at < range.to;
  });
  const waits = merged.map((pull) => Date.parse(pull.mergedAt as string) - Date.parse(pull.createdAt));
  const reviews = merged.flatMap((pull) => {
    const first = pull.reviews.find(({ author }) => author !== pull.author && !isBot(author));
    return first ? [Date.parse(first.at) - Date.parse(pull.createdAt)] : [];
  });
  const steps = MERGE_STEPS.map(() => 0);
  for (const pull of merged) {
    const step = mergeStep(pull);
    steps[step] = (steps[step] ?? 0) + 1;
  }
  return { merged: merged.length, toMerge: median(waits), toReview: median(reviews), reviewed: reviews.length, steps };
}

function botCheck(github: GitHubHistory): (login: string) => boolean {
  return (login) => github.accounts[login.toLowerCase()]?.bot === true || isBotName(login);
}

/** The pull requests open longest, oldest first; those of bots only with `bots`. */
export function oldestOpen(github: GitHubHistory, bots: boolean, limit: number): GitHubHistory["open"] {
  const isBot = botCheck(github);
  return github.open.filter(({ author }) => bots || !isBot(author)).slice(0, limit);
}

/** The days of the calendar, by week from Monday, for the 53 weeks that end with the one of `now`. */
export function calendarWeeks(events: InsightEvent[], now: number): { day: string; from: number; count: number }[][] {
  const counts = new Map<string, number>();
  for (const { at } of events) {
    const day = localDate(new Date(at));
    counts.set(day, (counts.get(day) ?? 0) + 1);
  }
  const monday = midnight(now, -((new Date(now).getDay() + 6) % 7));
  return Array.from({ length: 53 }, (_, week) =>
    Array.from({ length: 7 }, (_, weekday) => midnight(monday, (week - 52) * 7 + weekday))
      .filter((from) => from <= now)
      .map((from) => {
        const day = localDate(new Date(from));
        return { day, from, count: counts.get(day) ?? 0 };
      }),
  );
}

/** Commits by weekday (Monday first) and hour, by each author's own clock. */
export function weekHours(events: InsightEvent[]): number[][] {
  const hours = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0));
  for (const { clock } of events) {
    const row = clock && hours[clock.day];
    if (row) row[clock.hour] = (row[clock.hour] ?? 0) + 1;
  }
  return hours;
}

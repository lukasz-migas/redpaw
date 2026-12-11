/** Date ranges and grouping for the activity tab, shared by the page and its tests. */

import type { ActivityItem, ActivityKind } from "./types.ts";

export const ACTIVITY_PRESETS = ["today", "yesterday", "week", "last-week"] as const;
export type ActivityPreset = (typeof ACTIVITY_PRESETS)[number];

export const ACTIVITY_PRESET_LABEL: Record<ActivityPreset, string> = {
  today: "Today",
  yesterday: "Yesterday",
  week: "This week",
  "last-week": "Last week",
};

export const ACTIVITY_KIND_LABEL: Record<ActivityKind, string> = {
  commit: "Commit",
  "pull-opened": "Opened pull request",
  "pull-merged": "Merged pull request",
  review: "Reviewed",
  "issue-opened": "Opened issue",
  "issue-closed": "Closed issue",
};

/** A local date as YYYY-MM-DD. */
export function localDate(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function shifted(date: Date, days: number): Date {
  const copy = new Date(date);
  copy.setDate(copy.getDate() + days);
  return copy;
}

/** The first and last day of a preset, local time; weeks start on Monday. */
export function presetRange(preset: ActivityPreset, today: Date): { from: string; to: string } {
  const monday = shifted(today, -((today.getDay() + 6) % 7));
  switch (preset) {
    case "today":
      return { from: localDate(today), to: localDate(today) };
    case "yesterday":
      return { from: localDate(shifted(today, -1)), to: localDate(shifted(today, -1)) };
    case "week":
      return { from: localDate(monday), to: localDate(today) };
    case "last-week":
      return { from: localDate(shifted(monday, -7)), to: localDate(shifted(monday, -1)) };
  }
}

export interface ActivityDay {
  day: string;
  repos: { repo: string; items: ActivityItem[] }[];
}

/** Items grouped by local day (newest first), then by repo in the order they first appear. */
export function groupActivity(items: ActivityItem[]): ActivityDay[] {
  const days = new Map<string, Map<string, ActivityItem[]>>();
  for (const item of [...items].sort((a, b) => Date.parse(b.date) - Date.parse(a.date))) {
    const day = localDate(new Date(item.date));
    const repos = days.get(day) ?? new Map<string, ActivityItem[]>();
    days.set(day, repos);
    repos.set(item.repo, [...(repos.get(item.repo) ?? []), item]);
  }
  return [...days].map(([day, repos]) => ({
    day,
    repos: [...repos].map(([repo, list]) => ({ repo, items: list })),
  }));
}

/** The timeline as markdown, by day and repo, to paste into a standup. */
export function activityMarkdown(items: ActivityItem[]): string {
  return groupActivity(items)
    .map(({ day, repos }) => {
      const lines = repos.flatMap(({ repo, items: list }) => [
        `- **${repo}**`,
        ...list.map((item) => {
          const ref = item.number ? ` #${item.number}` : item.sha ? ` ${item.sha.slice(0, 7)}` : "";
          const label = item.kind === "commit" ? "" : `${ACTIVITY_KIND_LABEL[item.kind]}${ref}: `;
          return `  - ${label}${item.title}`;
        }),
      ]);
      return [`### ${day}`, ...lines].join("\n");
    })
    .join("\n\n");
}

/** The kinds in the order the summary counts, stacks and colors them. */
export const ACTIVITY_KINDS: readonly ActivityKind[] = [
  "commit",
  "pull-opened",
  "pull-merged",
  "review",
  "issue-opened",
  "issue-closed",
];

/** Repos the summary shows by name; the rest are one "Other" row. */
export const MAX_SUMMARY_REPOS = 8;

export type ActivityCounts = Record<ActivityKind, number>;

/** Counts of one day, one hour or one repo. */
export interface ActivityBar {
  /** YYYY-MM-DD for a day, "00" to "23" for an hour, the repo (or "Other") for a repo. */
  key: string;
  counts: ActivityCounts;
  total: number;
}

/** Totals and breakdowns of the activity in a range, for the cards and plots of the activity tab. */
export interface ActivitySummary {
  counts: ActivityCounts;
  /** Commits on a remote-tracking branch. */
  pushed: number;
  additions: number;
  deletions: number;
  /** "hour" when the range is a single day. */
  unit: "day" | "hour";
  /** Every day from `from` to `to`, or every hour of the one day, in order, empty ones too. */
  timeline: ActivityBar[];
  /** Most active first, at most MAX_SUMMARY_REPOS and an "Other" row for the rest. */
  repos: ActivityBar[];
}

function noCounts(): ActivityCounts {
  return Object.fromEntries(ACTIVITY_KINDS.map((kind) => [kind, 0])) as ActivityCounts;
}

function emptyBar(key: string): ActivityBar {
  return { key, counts: noCounts(), total: 0 };
}

function add(bar: ActivityBar, kind: ActivityKind): void {
  bar.counts[kind] += 1;
  bar.total += 1;
}

/** Count `items` by kind, by day (by hour for a single day) and by repo, local time. */
export function summarizeActivity(items: ActivityItem[], from: string, to: string): ActivitySummary {
  const unit = from === to ? "hour" : "day";
  const timeline = new Map<string, ActivityBar>();
  if (unit === "hour") {
    for (let hour = 0; hour < 24; hour++) {
      const key = String(hour).padStart(2, "0");
      timeline.set(key, emptyBar(key));
    }
  } else {
    for (let day = new Date(`${from}T12:00:00`); localDate(day) <= to; day = shifted(day, 1)) {
      timeline.set(localDate(day), emptyBar(localDate(day)));
    }
  }

  const summary: ActivitySummary = {
    counts: noCounts(),
    pushed: 0,
    additions: 0,
    deletions: 0,
    unit,
    timeline: [...timeline.values()],
    repos: [],
  };
  const repos = new Map<string, ActivityBar>();
  for (const item of items) {
    summary.counts[item.kind] += 1;
    if (item.kind === "commit") {
      summary.additions += item.additions ?? 0;
      summary.deletions += item.deletions ?? 0;
      if (item.pushed) summary.pushed += 1;
    }
    const when = new Date(item.date);
    const slot = timeline.get(unit === "hour" ? String(when.getHours()).padStart(2, "0") : localDate(when));
    // a commit is found by its commit date but dated by its author date, so one can fall outside the range
    if (slot) add(slot, item.kind);
    const repo = repos.get(item.repo) ?? emptyBar(item.repo);
    repos.set(item.repo, repo);
    add(repo, item.kind);
  }

  const ranked = [...repos.values()].sort((a, b) => b.total - a.total || a.key.localeCompare(b.key));
  summary.repos = ranked.slice(0, MAX_SUMMARY_REPOS);
  const rest = ranked.slice(MAX_SUMMARY_REPOS);
  if (rest.length > 0) {
    const other = emptyBar("Other");
    for (const repo of rest) {
      for (const kind of ACTIVITY_KINDS) other.counts[kind] += repo.counts[kind];
      other.total += repo.total;
    }
    summary.repos.push(other);
  }
  return summary;
}

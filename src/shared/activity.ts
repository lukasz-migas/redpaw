/** Date ranges and grouping for the activity tab, shared by the page and its tests. */

import type { ActivityItem, ActivityKind } from "./types.ts";

export const ACTIVITY_PRESETS = ["24h", "7d", "30d"] as const;
export type ActivityPreset = (typeof ACTIVITY_PRESETS)[number];

export const ACTIVITY_PRESET_LABEL: Record<ActivityPreset, string> = {
  "24h": "Past 24 hours",
  "7d": "7 days",
  "30d": "30 days",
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

/**
 * The first and last day of a preset, local time. The days that hold the window, so the past 24
 * hours are yesterday and today; `presetStart` trims them to the moment.
 */
export function presetRange(preset: ActivityPreset, today: Date): { from: string; to: string } {
  const days = { "24h": 1, "7d": 6, "30d": 29 }[preset];
  return { from: localDate(shifted(today, -days)), to: localDate(today) };
}

/** When a preset starts, in ms, when that is before the start of its first day (the past 24 hours). */
export function presetStart(preset: ActivityPreset, now: Date): number | null {
  return preset === "24h" ? now.getTime() - 86_400_000 : null;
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
  /** "hour" when the range is a single day or a window of 24 hours. */
  unit: "day" | "hour";
  /** Every day from `from` to `to`, or every hour of the one day or window, in order, empty ones too. */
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

/**
 * Count `items` by kind, by day (by hour for a single day) and by repo, local time. With `since`
 * (ms) the window is the 24 hours from then, by hour, starting at the hour `since` falls in.
 */
export function summarizeActivity(
  items: ActivityItem[],
  from: string,
  to: string,
  since: number | null = null,
): ActivitySummary {
  const unit = from === to || since !== null ? "hour" : "day";
  const timeline = new Map<string, ActivityBar>();
  if (unit === "hour") {
    const first = since === null ? 0 : new Date(since).getHours();
    for (let step = 0; step < 24; step++) {
      const key = String((first + step) % 24).padStart(2, "0");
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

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

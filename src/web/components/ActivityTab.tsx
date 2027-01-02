/**
 * What the user did in a day or a week, across every repo: their commits from the local clones and
 * their pull requests, reviews and issues on GitHub, with summary cards and plots and a standup to copy.
 */

import { useMutation } from "@tanstack/react-query";
import {
  Check,
  Copy,
  GitCommit,
  GitMerge,
  GitPullRequest,
  type LucideIcon,
  MessageSquare,
  Sparkles,
} from "lucide-react";
import { useContext, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import {
  ACTIVITY_KIND_LABEL,
  ACTIVITY_PRESET_LABEL,
  ACTIVITY_PRESETS,
  type ActivityPreset,
  activityMarkdown,
  groupActivity,
  presetRange,
  presetStart,
  summarizeActivity,
} from "../../shared/activity.ts";
import { activityInGroup } from "../../shared/groups.ts";
import {
  type ActivityItem,
  type ActivityKind,
  AI_PROVIDERS,
  type RepoGroup,
  type Snapshot,
} from "../../shared/types.ts";
import { post, useActivity, useConfig } from "../api.ts";
import { BoardSlugs } from "../boardSlugs.ts";
import { useListPlace } from "../listPlace.ts";
import { issueHref, pullHref, repoHref, setHashQuery, useHashQuery } from "../route.ts";
import { ActivitySummaryPanel } from "./ActivitySummary.tsx";
import { ErrorText } from "./form.tsx";
import { Markdown } from "./Markdown.tsx";
import { ActivityLoading } from "./PageLoading.tsx";

const ICON: Record<ActivityKind, LucideIcon> = {
  commit: GitCommit,
  "pull-opened": GitPullRequest,
  "pull-merged": GitMerge,
  review: MessageSquare,
  "issue-opened": MessageSquare,
  "issue-closed": Check,
};

/**
 * In the app for commits of a clone and pull requests, and for issues of repos on the board
 * (`slugs`, lower-cased); on GitHub for other issues.
 */
function itemHref(item: ActivityItem, slugs: ReadonlySet<string>): string | null {
  if (item.sha && item.key) return repoHref(item.key, { tab: "commits", commit: item.sha });
  if (item.kind.startsWith("pull") || item.kind === "review") {
    return item.number ? pullHref(item.repo, item.number) : item.url;
  }
  if (item.number && slugs.has(item.repo.toLowerCase())) return issueHref(item.repo, item.number);
  return item.url;
}

/** Hides the text of a toolbar button, leaving its icon and tooltip, when the row lacks the room for it. */
const TOOLBAR_TEXT = "@max-[54rem]/toolbar:sr-only";

/** A button that copies `text`, and says so for a moment. */
export function CopyButton({
  text,
  label,
  size = "xs",
}: {
  text: string;
  label: string;
  /** "control" in a toolbar. */
  size?: "xs" | "control";
}) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="outline"
      size={size}
      title={label}
      onClick={() =>
        navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        })
      }
    >
      {copied ? <Check /> : <Copy />} <span className={TOOLBAR_TEXT}>{copied ? "Copied" : label}</span>
    </Button>
  );
}

/** The dates the address of the activity tab gives: `from` and `to` when both are dates in order. */
function typedRange(query: URLSearchParams): { from: string; to: string } | null {
  const from = query.get("from");
  const to = query.get("to");
  const date = /^\d{4}-\d{2}-\d{2}$/;
  return from && to && date.test(from) && date.test(to) && from <= to ? { from, to } : null;
}

/**
 * The preset the address of the activity tab names, the past 24 hours when it names none; null when
 * it gives dates, which are used as they are.
 */
export function activityPreset(query: URLSearchParams): ActivityPreset | null {
  if (typedRange(query)) return null;
  return ACTIVITY_PRESETS.find((name) => name === query.get("period")) ?? "24h";
}

/** The days the address of the activity tab asks for: its dates, otherwise its preset. */
export function activityRange(query: URLSearchParams, today: Date): { from: string; to: string } {
  const preset = activityPreset(query);
  return preset ? presetRange(preset, today) : (typedRange(query) as { from: string; to: string });
}

/**
 * The "My activity" tab: your commits, pull requests, reviews and issues by day, with a copy and an
 * AI standup; only in the repos of `group` when one is picked.
 */
export function ActivityTab({
  group = null,
  remote,
}: {
  group?: RepoGroup | null;
  /** The GitHub repos of the board, to find the row of a renamed one. */
  remote?: Snapshot["remote"];
}) {
  const config = useConfig();
  const slugs = useContext(BoardSlugs);
  // in the address, so back and reload keep the period; a preset is kept by name, so it moves with the days
  const query = useHashQuery();
  const range = activityRange(query, new Date());
  const activity = useActivity(range.from, range.to);
  const list = useRef<HTMLElement>(null);
  useListPlace(list, !activity.isPending);
  const standup = useMutation({
    mutationFn: () =>
      post<{ summary: string; provider: string }>("/api/activity/standup", {
        ...range,
        since,
        group: group?.name ?? null,
      }),
  });
  const choose = (next: { period?: ActivityPreset; from?: string; to?: string }) => {
    // a start typed after the end (or the other way round) swaps them, rather than being dropped
    const [from, to] = next.from && next.to && next.from > next.to ? [next.to, next.from] : [next.from, next.to];
    setHashQuery({ period: next.period === "24h" ? undefined : next.period, from, to });
    standup.reset();
  };
  // dates typed in are used as they are; only the named past 24 hours start mid-day, so they are trimmed
  const preset = activityPreset(query);
  const since = preset ? presetStart(preset, new Date()) : null;
  const items = activityInGroup(activity.data?.items ?? [], group, remote).filter(
    (item) => since === null || Date.parse(item.date) >= since,
  );
  const aiOn = config !== undefined && config.summaryAi.provider !== "none";
  const github = !activity.data?.problems.some((problem) => problem.startsWith("GitHub"));

  return (
    <section ref={list} aria-label="My activity" className="space-y-3">
      <div className="@container/toolbar">
        <div className="flex flex-wrap items-center gap-1.5">
          <Segmented
            label="Period"
            value={preset ?? undefined}
            options={ACTIVITY_PRESETS.map((name: ActivityPreset) => ({
              value: name,
              label:
                name === "24h" ? (
                  <span>
                    <span className="@max-[40rem]/toolbar:sr-only">Past </span>24 hours
                  </span>
                ) : (
                  ACTIVITY_PRESET_LABEL[name]
                ),
            }))}
            onChange={(period) => choose({ period })}
          />
          <Input
            type="date"
            aria-label="From"
            className="w-36 pointer-coarse:h-11 pointer-fine:text-sm @max-[40rem]/toolbar:w-34"
            value={range.from}
            max={range.to}
            onChange={(event) => event.target.value && choose({ ...range, from: event.target.value })}
          />
          <span className="text-xs text-muted-foreground">to</span>
          <Input
            type="date"
            aria-label="To"
            className="w-36 pointer-coarse:h-11 pointer-fine:text-sm @max-[40rem]/toolbar:w-34"
            value={range.to}
            min={range.from}
            onChange={(event) => event.target.value && choose({ ...range, to: event.target.value })}
          />
          {items.length > 0 && (
            <span className="ml-auto flex gap-1.5">
              <CopyButton text={activityMarkdown(items)} label="Copy as markdown" size="control" />
              {aiOn && (
                <Button
                  variant="outline"
                  size="control"
                  disabled={standup.isPending}
                  title={`Write standup: sends this list to ${AI_PROVIDERS[config.summaryAi.provider]}`}
                  onClick={() => standup.mutate()}
                >
                  <Sparkles /> <span className={TOOLBAR_TEXT}>{standup.isPending ? "Writing" : "Write standup"}</span>
                </Button>
              )}
            </span>
          )}
        </div>
      </div>

      <ErrorText error={activity.error ?? standup.error} history={!activity.error} />
      {activity.data?.problems.map((problem) => (
        <p key={problem} className="text-xs text-muted-foreground">
          {problem}
        </p>
      ))}

      {items.length > 0 && (
        <ActivitySummaryPanel summary={summarizeActivity(items, range.from, range.to, since)} github={github} />
      )}

      {standup.data && (
        <section className="space-y-2 rounded-lg border bg-card p-3">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Sparkles className="size-3.5" /> Standup by {standup.data.provider}
            <span className="ml-auto">
              <CopyButton text={standup.data.summary} label="Copy" />
            </span>
          </div>
          <Markdown text={standup.data.summary} images={false} />
        </section>
      )}

      {activity.isPending ? (
        <ActivityLoading />
      ) : items.length === 0 ? (
        <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
          Nothing in this range.
        </p>
      ) : (
        groupActivity(items).map(({ day, repos }) => (
          <section key={day} className="overflow-hidden rounded-lg border bg-card">
            <h3 className="border-b bg-muted/40 px-3 py-1.5 text-xs font-medium text-muted-foreground">
              {new Date(`${day}T12:00:00`).toLocaleDateString(undefined, {
                weekday: "long",
                month: "short",
                day: "numeric",
              })}
            </h3>
            <ul className="divide-y">
              {repos.map(({ repo, items: list }) => (
                <li key={repo} className="space-y-1 px-3 py-2">
                  <div className="truncate text-sm font-medium">{repo}</div>
                  {list.map((item) => {
                    const Icon = ICON[item.kind];
                    const href = itemHref(item, slugs);
                    const external = href !== null && !href.startsWith("#");
                    const id = `${item.kind}:${item.sha ?? item.url}`;
                    return (
                      <a
                        key={id}
                        href={href ?? undefined}
                        data-row={item.url ?? ""}
                        data-list-row={id}
                        // a link without an address takes no focus by itself, which moving to it needs
                        tabIndex={href ? undefined : -1}
                        className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
                        {...(external ? { target: "_blank", rel: "noreferrer" } : {})}
                      >
                        <Icon className="size-3 shrink-0" />
                        <span className="shrink-0">
                          {item.kind === "commit" ? item.sha?.slice(0, 7) : ACTIVITY_KIND_LABEL[item.kind]}
                          {item.number ? ` #${item.number}` : ""}
                        </span>
                        <span className="truncate text-foreground">{item.title}</span>
                        <span className="ml-auto shrink-0 tabular-nums">
                          {new Date(item.date).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}
                        </span>
                      </a>
                    );
                  })}
                </li>
              ))}
            </ul>
          </section>
        ))
      )}
    </section>
  );
}

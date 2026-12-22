/**
 * The Insights tab of a repo page (ADR 0031): what happened over a period, compared with the one
 * before, how pull requests moved, where the code changes most, who did it and when. Every number
 * opens the list behind it.
 */

import { ArrowDown, ArrowUp, Bot, FileCog } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { cn } from "@/lib/utils";
import {
  buildInsights,
  calendarWeeks,
  type GitHubHistory,
  hotspots,
  INSIGHT_PERIODS,
  type InsightEvent,
  type InsightKind,
  type InsightPeriod,
  type InsightRange,
  insightBuckets,
  insightRange,
  insightUnit,
  lineTotals,
  MERGE_STEPS,
  mergeStep,
  oldestOpen,
  PERSON_KINDS,
  type PersonStats,
  peopleStats,
  perBucket,
  pullFlow,
  touches,
  weekHours,
  within,
  withoutBots,
} from "../../shared/insights.ts";
import type { LocalRepo, RemoteRepo } from "../../shared/types.ts";
import { ago, useCommitHistory, useGitHubHistory } from "../api.ts";
import { closeOverlay, navigate, openOverlay, pullHref, type RepoParams, repoHref } from "../route.ts";
import { ErrorText } from "./form.tsx";
import { Avatar, InsightList, LineCounts } from "./InsightList.tsx";
import {
  CommitCalendar,
  count,
  HourGrid,
  hourLabel,
  InsightPlot,
  type PlotSeries,
  rangeLabel,
  Sparkbars,
  useNarrow,
} from "./InsightPlots.tsx";
import { InsightsLoading } from "./PageLoading.tsx";
import { Section } from "./Section.tsx";

const DEFAULT_PERIOD: InsightPeriod = "90d";

/** What a list or a plot can show: the kinds of event it counts, and its name. */
const LISTS = {
  commits: { label: "Commits", kinds: ["commit"] },
  lines: { label: "Lines changed", kinds: ["commit"] },
  "pull-opened": { label: "PRs opened", kinds: ["pull-opened"] },
  "pull-merged": { label: "PRs merged", kinds: ["pull-merged"] },
  "pull-closed": { label: "PRs closed unmerged", kinds: ["pull-closed"] },
  "issue-opened": { label: "Issues opened", kinds: ["issue-opened"] },
  "issue-closed": { label: "Issues closed", kinds: ["issue-closed"] },
  comments: { label: "Comments", kinds: ["comment", "review-comment"] },
  pulls: { label: "Pull requests", kinds: ["pull-opened", "pull-merged", "pull-closed"] },
  issues: { label: "Issues", kinds: ["issue-opened", "issue-closed"] },
  all: { label: "Activity", kinds: PERSON_KINDS },
} as const satisfies Record<string, { label: string; kinds: readonly InsightKind[] }>;
type ListName = keyof typeof LISTS;

const isList = (name: string | undefined): name is ListName => name !== undefined && Object.hasOwn(LISTS, name);

const CARDS = [
  "commits",
  "lines",
  "pull-opened",
  "pull-merged",
  "pull-closed",
  "issue-opened",
  "issue-closed",
  "comments",
] as const satisfies ListName[];

const METRICS = ["commits", "lines", "pulls", "issues", "comments"] as const satisfies ListName[];
type Metric = (typeof METRICS)[number];

/** Names cut short where all of them have to fit the width of a phone. */
const SHORT: Partial<Record<Metric, string>> = { lines: "Lines", pulls: "PRs" };

/** A segmented control on a phone: one row, as wide as the page, whatever the length of its names. */
const ONE_ROW =
  "max-sm:flex max-sm:w-full max-sm:flex-nowrap max-sm:[&>button]:min-w-0 max-sm:[&>button]:flex-auto max-sm:[&>button]:justify-center max-sm:[&>button]:px-1";

/** The series of each plot, in the colours the activity plots give the same kinds. */
const SERIES: Record<Exclude<Metric, "lines">, { kind: InsightKind; label: string; color: string }[]> = {
  commits: [{ kind: "commit", label: "commits", color: "var(--series-1)" }],
  pulls: [
    { kind: "pull-opened", label: "opened", color: "var(--series-2)" },
    { kind: "pull-merged", label: "merged", color: "var(--series-3)" },
    { kind: "pull-closed", label: "closed unmerged", color: "var(--series-4)" },
  ],
  issues: [
    { kind: "issue-opened", label: "opened", color: "var(--series-5)" },
    { kind: "issue-closed", label: "closed", color: "var(--series-6)" },
  ],
  comments: [
    { kind: "comment", label: "in conversations", color: "var(--series-1)" },
    { kind: "review-comment", label: "on code", color: "var(--series-2)" },
  ],
};

const FROM_GIT: readonly ListName[] = ["commits", "lines"];

/** A length of time in the unit that reads best. */
export function span(ms: number): string {
  const hours = ms / 3_600_000;
  if (hours < 1) return `${Math.max(1, Math.round(ms / 60_000))} min`;
  const [value, unit] = hours < 48 ? [hours, "h"] : [hours / 24, "days"];
  return `${value.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit}`;
}

/** How a number compares with the period before, in words; more is not always better, so without a colour. */
function Change({ now, before, show = count }: { now: number; before: number; show?: (value: number) => string }) {
  // what reads the same is the same
  if (show(now) === show(before)) return <>same as before</>;
  const Arrow = now > before ? ArrowUp : ArrowDown;
  return (
    <span className="inline-flex items-center gap-0.5">
      <Arrow aria-hidden="true" className="size-3 shrink-0" /> {now > before ? "up" : "down"} from {show(before)}
    </span>
  );
}

/** The moment from which nothing `list` counts is missing from what was read, in ms; null when all is there. */
function completeFrom(list: ListName, commitsSince: string | null, github: GitHubHistory | null): number | null {
  const kind = LISTS[list].kinds[0];
  const since = kind.startsWith("commit")
    ? commitsSince
    : kind.startsWith("pull")
      ? github?.completeSince.pulls
      : kind.startsWith("issue")
        ? github?.completeSince.issues
        : github?.completeSince.comments;
  return since ? Date.parse(since) : null;
}

/** The range an address names as "from-to" in ms, or null. */
function rangeParam(value: string | undefined): InsightRange | null {
  const [, from, to] = /^(\d+)-(\d+)$/.exec(value ?? "") ?? [];
  return from && to ? { from: Number(from), to: Number(to) } : null;
}

const PANEL = "min-w-0 space-y-4 rounded-lg border bg-card p-4 max-sm:p-3";
const ROW =
  "cursor-pointer rounded-md outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-foreground";

/** The Insights tab. Its settings and the open list are in the address, so back and reload keep them. */
export function InsightsTab({
  repoKey,
  local,
  remote,
  params,
  now,
}: {
  repoKey: string;
  /** The clone; without one, commits and lines are not counted. */
  local: LocalRepo | null;
  /** The repo on GitHub; without it, only commits and lines are. */
  remote: RemoteRepo | null;
  params: RepoParams;
  now: number;
}) {
  const period = INSIGHT_PERIODS.find((name) => name === params.period) ?? DEFAULT_PERIOD;
  const bots = params.bots === "1";
  const generated = params.generated === "1";
  const commits = useCommitHistory(repoKey, local !== null);
  // a clone or repo that is gone can still have an answer in the cache
  const history = (local && commits.data) ?? null;
  const release = history?.releases[0] ?? null;
  // the ranges only change with the day, not with every tick of the clock
  const today = new Date(now).setHours(0, 0, 0, 0);
  const { range: asked, previous } = useMemo(
    () => insightRange(period, today, release?.date ?? null),
    [period, today, release?.date],
  );
  const since = (previous ?? asked).from;
  // since the last release starts at a tag, which the clone names
  const ready = period !== "release" || local === null || !commits.isPending;
  const github = useGitHubHistory(repoKey, since, remote !== null && ready);
  const remoteData = (remote && github.data) ?? null;

  const narrow = useNarrow();
  const insights = useMemo(() => {
    const all = buildInsights(history, remoteData, { generated });
    return bots ? all : withoutBots(all);
  }, [history, remoteData, generated, bots]);

  const view = useMemo(() => {
    // "all time" starts with the first thing that happened
    const first = insights.events[0]?.at ?? today;
    const range = { from: asked.from === Number.NEGATIVE_INFINITY ? first : asked.from, to: asked.to };
    const unit = insightUnit(range, narrow);
    const buckets = insightBuckets(range, unit);
    // the small plots of people have no room for months of days
    const peopleBuckets = unit === "day" && buckets.length > 45 ? insightBuckets(range, "week") : buckets;
    const events = within(insights.events, range);
    // nothing to compare with in a repo that started in this period
    const older = previous && first < range.from ? previous : null;
    return {
      range,
      unit,
      buckets,
      events,
      lines: lineTotals(events),
      people: peopleStats(events, insights.people, peopleBuckets),
      peopleBuckets,
      older: older && {
        range: older,
        buckets: insightBuckets(older, unit),
        events: within(insights.events, older),
      },
    };
  }, [insights, asked, previous, today, narrow]);

  // only known once the commits are read
  const partial = history !== null && !history.lines;
  const available = METRICS.filter((name) =>
    name === "lines" && partial ? false : FROM_GIT.includes(name) ? local : remote,
  );
  const metric = available.find((name) => name === params.metric) ?? available[0] ?? "commits";
  const set = (next: RepoParams) => navigate(repoHref(repoKey, { ...params, tab: "insights", ...next }), true);
  const open = (next: {
    list: ListName;
    at?: InsightRange;
    hour?: string;
    step?: string;
    who?: string;
    path?: string;
  }) =>
    openOverlay(
      repoHref(repoKey, {
        ...params,
        tab: "insights",
        ...next,
        at: next.at && `${Math.round(next.at.from)}-${Math.round(next.at.to)}`,
      }),
    );

  if (commits.isPending && local && github.isPending) return <InsightsLoading />;

  const total = (events: InsightEvent[], list: ListName) => {
    if (list === "lines") {
      const { additions, deletions } = lineTotals(events);
      return additions + deletions;
    }
    return events.filter(({ kind }) => (LISTS[list].kinds as readonly InsightKind[]).includes(kind)).length;
  };
  /** Whether the whole of `range` was read for what `list` counts. */
  const complete = (list: ListName, range: InsightRange) => {
    const from = completeFrom(list, history?.completeSince ?? null, remoteData);
    return from === null || from <= range.from;
  };
  const older = view.older;
  const missing = (["commits", "pulls", "issues", "comments"] as const).flatMap((list) => {
    const from = completeFrom(list, history?.completeSince ?? null, remoteData);
    return from !== null && from > (asked.from === Number.NEGATIVE_INFINITY ? 0 : asked.from)
      ? [`${LISTS[list].label} before ${rangeLabel({ from, to: from + 1 })}`]
      : [];
  });
  const hidden = within(insights.generated, view.range).reduce((sum, { lines }) => sum + lines, 0);
  const leftOut = bots ? [] : [...insights.people.values()].filter((person) => person.bot).map((person) => person.name);
  const commitEvents = view.events.filter(({ kind }) => kind === "commit");

  const plotted = (): { up: PlotSeries[]; down?: PlotSeries; previous?: { up: number[]; down?: number[] } } => {
    const compare = older && complete(metric, older.range) ? older : null;
    // both end on a whole step, so the last ones face each other
    const align = (values: number[]) =>
      view.buckets.map((_, index) => values[values.length - view.buckets.length + index] ?? 0);
    if (metric === "lines") {
      const added = (event: InsightEvent) => event.additions;
      const deleted = (event: InsightEvent) => event.deletions;
      return {
        up: [{ key: "added", label: "added", color: "var(--ok)", values: perBucket(view.events, view.buckets, added) }],
        down: {
          key: "deleted",
          label: "deleted",
          color: "var(--bad)",
          values: perBucket(view.events, view.buckets, deleted),
        },
        previous: compare
          ? {
              up: align(perBucket(compare.events, compare.buckets, added)),
              down: align(perBucket(compare.events, compare.buckets, deleted)),
            }
          : undefined,
      };
    }
    const kinds = SERIES[metric].map(({ kind }) => kind);
    return {
      up: SERIES[metric].map(({ kind, label, color }) => ({
        key: kind,
        label,
        color,
        values: perBucket(
          view.events.filter((event) => event.kind === kind),
          view.buckets,
        ),
      })),
      previous: compare
        ? {
            up: align(
              perBucket(
                compare.events.filter((event) => kinds.includes(event.kind)),
                compare.buckets,
              ),
            ),
          }
        : undefined,
    };
  };
  const plot = plotted();
  const waiting = FROM_GIT.includes(metric) ? commits.isPending : github.isPending;
  const failed = FROM_GIT.includes(metric) ? commits.isError : github.isError;

  const listed = isList(params.list) ? params.list : null;
  const listRange = rangeParam(params.at) ?? view.range;
  const listEvents = () => {
    if (!listed) return [];
    const kinds: readonly InsightKind[] = LISTS[listed].kinds;
    // a day of the calendar can be outside the period, so this looks through everything read
    const found = within(insights.events, listRange).filter(
      (event) =>
        kinds.includes(event.kind) &&
        (!params.who || event.who === params.who) &&
        (!params.hour || (event.clock && `${event.clock.day}-${event.clock.hour}` === params.hour)) &&
        (!params.path || touches(event, params.path)),
    );
    if (params.step) {
      const pulls = remoteData?.pulls.filter((pull) => String(mergeStep(pull)) === params.step) ?? [];
      const numbers = new Set<number | null>(pulls.map(({ number }) => number));
      return found.filter(({ number }) => numbers.has(number)).reverse();
    }
    const size = (event: InsightEvent) => event.additions + event.deletions;
    return listed === "lines" ? found.sort((a, b) => size(b) - size(a)) : found.reverse();
  };

  return (
    <div className="space-y-8">
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Segmented
            label="Period"
            className={ONE_ROW}
            value={period}
            options={[
              { value: "30d" as InsightPeriod, label: "30 days" },
              { value: "90d", label: "90 days" },
              { value: "1y", label: "1 year" },
              { value: "all", label: "All time" },
              ...(release || period === "release"
                ? [
                    {
                      value: "release" as const,
                      label: (
                        <span className="truncate">{release ? `Since ${release.tag}` : "Since last release"}</span>
                      ),
                    },
                  ]
                : []),
            ]}
            onChange={(value) => set({ period: value === DEFAULT_PERIOD ? undefined : value })}
          />
          <Button
            variant="toggle"
            size="sm"
            className="pointer-coarse:h-11"
            aria-pressed={bots}
            title="Count commits, pull requests and comments made by bots"
            onClick={() => set({ bots: bots ? undefined : "1" })}
          >
            <Bot /> Bots
          </Button>
          {local && !partial && (
            <Button
              variant="toggle"
              size="sm"
              className="pointer-coarse:h-11"
              aria-pressed={generated}
              title="Count lines in lock files and generated files"
              onClick={() => set({ generated: generated ? undefined : "1" })}
            >
              <FileCog /> Generated files
            </Button>
          )}
        </div>
        <ErrorText error={commits.error} />
        <ErrorText error={github.error} />
        {!local && (
          <p className="text-sm text-muted-foreground">
            Commits, changed lines and hotspots need a clone on this machine.
          </p>
        )}
        {partial && (
          <p className="text-sm text-muted-foreground">
            Changed lines and hotspots need a full clone; this one was made without the contents of old files.
          </p>
        )}

        <div className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-4 xl:grid-cols-[1fr_1.5fr_repeat(6,1fr)]">
          {CARDS.map((list) => {
            const git = FROM_GIT.includes(list);
            const known = list === "lines" && partial ? null : git ? history : remoteData;
            const pending = git ? local !== null && commits.isPending : remote !== null && github.isPending;
            const comparable = older && complete(list, older.range);
            return (
              <button
                key={list}
                type="button"
                disabled={!known}
                onClick={() => open({ list })}
                className="cursor-pointer bg-card px-3 py-2.5 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-foreground focus-visible:ring-inset disabled:cursor-default disabled:hover:bg-card"
              >
                <span className="block truncate text-xs text-muted-foreground" title={LISTS[list].label}>
                  {list === "pull-closed" ? "Closed unmerged" : LISTS[list].label}
                </span>
                <span
                  className={cn(
                    "block font-semibold whitespace-nowrap",
                    list === "lines" ? "text-base leading-7" : "text-xl",
                  )}
                >
                  {!known ? (
                    pending ? (
                      <span className="text-muted-foreground">...</span>
                    ) : (
                      "-"
                    )
                  ) : list === "lines" ? (
                    <LineCounts {...view.lines} />
                  ) : (
                    count(total(view.events, list))
                  )}
                </span>
                <span className="block h-4 truncate text-xs text-muted-foreground">
                  {known && comparable && <Change now={total(view.events, list)} before={total(older.events, list)} />}
                </span>
              </button>
            );
          })}
        </div>

        <div className={PANEL}>
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <Segmented
              label="What the plot shows"
              className={ONE_ROW}
              value={metric}
              options={available.map((value) => ({
                value,
                label: (narrow && SHORT[value]) || LISTS[value].label,
              }))}
              onChange={(value) => set({ metric: value === available[0] ? undefined : value })}
            />
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {[...plot.up, ...(plot.down ? [plot.down] : [])].map((series, _, all) =>
                all.length > 1 ? (
                  <span key={series.key} className="flex items-center gap-1.5">
                    <span className="size-2.5 rounded-[2px]" style={{ background: series.color }} /> {series.label}
                  </span>
                ) : null,
              )}
              {plot.previous && older && (
                <span className="flex items-center gap-1.5">
                  <span className="size-2.5 rounded-[2px] border-t border-muted-foreground/60 bg-muted-foreground/20" />{" "}
                  {rangeLabel(older.range)}
                </span>
              )}
            </div>
          </div>
          {waiting || failed ? (
            <p role="status" className="grid h-[230px] place-items-center text-sm text-muted-foreground">
              {failed ? "Could not be read" : `Reading ${LISTS[metric].label.toLowerCase()}`}
            </p>
          ) : (
            <InsightPlot
              // what was pointed at is another stretch of time in another period
              key={`${view.unit}:${view.range.from}`}
              label={LISTS[metric].label}
              buckets={view.buckets}
              unit={view.unit}
              {...plot}
              releases={(history?.releases ?? []).map(({ tag, date }) => ({ tag, at: Date.parse(date) }))}
              onPick={(at) => open({ list: metric, at })}
            />
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          {[
            local && `Commits on ${history?.branch ?? "the default branch"} as last fetched, without merges.`,
            hidden > 0 && `${hidden.toLocaleString()} changed lines in lock files and generated files are left out.`,
            leftOut.length > 0 && `Bots left out: ${leftOut.join(", ")}.`,
            missing.length > 0 && `Not counted, as there is too much to read: ${missing.join(", ")}.`,
          ]
            .filter(Boolean)
            .join(" ")}
        </p>
      </div>

      {/* one of the headings has a switch beside it: the same height keeps the two panels level */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2 [&>section>div:first-child]:min-h-8">
        {remoteData && remote && (
          <FlowSection
            github={remoteData}
            slug={remote.slug}
            range={view.range}
            previous={older && complete("pulls", older.range) ? older.range : null}
            bots={bots}
            now={now}
            onPick={(step) => open({ list: "pull-merged", step: String(step) })}
          />
        )}
        {remote && github.isPending && (
          <Section title="Pull request flow">
            <p className={cn(PANEL, "text-sm text-muted-foreground")}>Reading pull requests</p>
          </Section>
        )}
        {history?.lines && <HotspotSection events={commitEvents} onPick={(path) => open({ list: "commits", path })} />}
      </div>

      {view.people.length > 0 && (
        <PeopleSection
          people={view.people}
          buckets={view.peopleBuckets}
          commits={history !== null}
          onPick={(who) => open({ list: "all", who })}
        />
      )}

      {history && (
        <Section title="Work rhythm">
          <div className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <CommitCalendar
              weeks={calendarWeeks(
                insights.events.filter(({ kind }) => kind === "commit"),
                now,
              )}
              onPick={(at) => open({ list: "commits", at })}
            />
            <HourGrid
              hours={weekHours(commitEvents)}
              onPick={(day, hour) => open({ list: "commits", hour: `${day}-${hour}` })}
            />
          </div>
        </Section>
      )}

      {listed && (
        <InsightList
          title={LISTS[listed].label}
          detail={[
            params.who && insights.people.get(params.who)?.name,
            params.path && (params.path === "/" ? "Files at the root" : params.path),
            params.step && MERGE_STEPS[Number(params.step)]?.label,
            params.hour && hourLabel(...(params.hour.split("-").map(Number) as [number, number])),
            rangeLabel(listRange),
          ]
            .filter(Boolean)
            .join(", ")}
          events={listEvents()}
          people={insights.people}
          repoKey={repoKey}
          slug={remote?.slug ?? null}
          onClose={() =>
            closeOverlay(
              repoHref(repoKey, {
                ...params,
                list: undefined,
                who: undefined,
                at: undefined,
                hour: undefined,
                step: undefined,
                path: undefined,
              }),
            )
          }
        />
      )}
    </div>
  );
}

/** A bar of a ranked list: its share of the longest one. */
function RankBar({ value, max, color }: { value: number; max: number; color: string }) {
  return (
    <span className="block h-2 min-w-0">
      <span
        className="block h-full rounded-r-[4px]"
        style={{ width: `${(value / Math.max(1, max)) * 100}%`, minWidth: value > 0 ? 2 : 0, background: color }}
      />
    </span>
  );
}

function Figure({ label, value, note }: { label: string; value: ReactNode; note: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-2xl font-semibold">{value}</div>
      <div className="text-xs text-muted-foreground">{note}</div>
    </div>
  );
}

/** How long merged pull requests took, and the ones open longest. */
function FlowSection({
  github,
  slug,
  range,
  previous,
  bots,
  now,
  onPick,
}: {
  github: GitHubHistory;
  slug: string;
  range: InsightRange;
  previous: InsightRange | null;
  bots: boolean;
  now: number;
  /** Open the pull requests that took one of MERGE_STEPS, by index. */
  onPick: (step: number) => void;
}) {
  const flow = pullFlow(github, range, bots);
  const before = previous && pullFlow(github, previous, bots);
  const waiting = oldestOpen(github, bots, 5);
  const most = Math.max(...flow.steps);
  const change = (value: number | null, old: number | null | undefined) =>
    value !== null && typeof old === "number" ? <Change now={value} before={old} show={span} /> : null;
  return (
    <Section title="Pull request flow">
      <div className={PANEL}>
        <div className="grid grid-cols-2 gap-4">
          <Figure
            label="Median time to merge"
            value={flow.toMerge === null ? "-" : span(flow.toMerge)}
            note={
              <>
                {change(flow.toMerge, before?.toMerge)}
                <span className="block">{flow.merged.toLocaleString()} merged</span>
              </>
            }
          />
          <Figure
            label="Median time to first review"
            value={flow.toReview === null ? "-" : span(flow.toReview)}
            note={
              <>
                {change(flow.toReview, before?.toReview)}
                <span className="block">
                  {flow.reviewed.toLocaleString()} of {flow.merged.toLocaleString()} merged had a review
                </span>
              </>
            }
          />
        </div>
        {flow.merged > 0 && (
          <div className="space-y-1.5">
            <h3 className="text-xs font-medium text-muted-foreground">Merged pull requests by time open</h3>
            <ul className="-mx-2">
              {MERGE_STEPS.map(({ label }, index) => (
                <li key={label}>
                  <button
                    type="button"
                    disabled={!flow.steps[index]}
                    onClick={() => onPick(index)}
                    className={cn(
                      ROW,
                      "grid w-full grid-cols-[5.5rem_1fr_2.5rem] items-center gap-2 px-2 py-0.5 text-left text-xs pointer-coarse:py-2 disabled:cursor-default disabled:hover:bg-transparent",
                    )}
                  >
                    <span className="text-muted-foreground">{label}</span>
                    <RankBar value={flow.steps[index] ?? 0} max={most} color="var(--series-3)" />
                    <span className="text-right tabular-nums">{flow.steps[index]}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="space-y-1">
          <h3 className="text-xs font-medium text-muted-foreground">Open the longest</h3>
          {waiting.length === 0 ? (
            <p className="text-sm text-muted-foreground">No pull request is open.</p>
          ) : (
            <ul className="-mx-2">
              {waiting.map((pull) => (
                <li key={pull.number}>
                  <a
                    href={pullHref(slug, pull.number)}
                    className={cn(ROW, "flex items-center gap-2 px-2 py-1 text-sm pointer-coarse:py-2.5")}
                  >
                    <span className="min-w-0 flex-1 truncate">{pull.title}</span>
                    <span className="text-xs text-muted-foreground">
                      {pull.isDraft && "draft "}#{pull.number}
                    </span>
                    <span className="w-9 text-right text-xs tabular-nums">{ago(pull.createdAt, now)}</span>
                  </a>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </Section>
  );
}

const HOTSPOTS = 10;

/** The files or folders most commits changed. */
function HotspotSection({ events, onPick }: { events: InsightEvent[]; onPick: (path: string) => void }) {
  const [by, setBy] = useState<"files" | "folders">("files");
  const spots = useMemo(() => hotspots(events, by, HOTSPOTS), [events, by]);
  const most = spots[0]?.commits ?? 0;
  return (
    <Section
      title="Hotspots"
      aside={
        <Segmented
          label="Hotspots by"
          value={by}
          options={[
            { value: "files", label: "Files" },
            { value: "folders", label: "Folders" },
          ]}
          onChange={setBy}
        />
      }
    >
      <div className={cn(PANEL, "space-y-1")}>
        <h3 className="flex justify-between text-xs font-medium text-muted-foreground">
          Changed by most commits <span>commits</span>
        </h3>
        {spots.length === 0 && <p className="text-sm text-muted-foreground">No commit changed a file.</p>}
        <ul className="-mx-2">
          {spots.map(({ place, commits, lines }) => {
            const name = place === "/" ? "Files at the root" : place;
            const cut = name.replace(/\/$/, "").lastIndexOf("/") + 1;
            return (
              <li key={place}>
                <button
                  type="button"
                  title={`${name}: ${commits.toLocaleString()} commits, ${lines.toLocaleString()} lines changed`}
                  onClick={() => onPick(place)}
                  className={cn(
                    ROW,
                    "grid w-full grid-cols-[1fr_2.5rem] items-center gap-x-2 gap-y-1 px-2 py-1 text-left pointer-coarse:py-2",
                  )}
                >
                  <span className="flex min-w-0 text-sm">
                    <span className="truncate text-muted-foreground">{name.slice(0, cut)}</span>
                    <span className="max-w-full shrink-0 truncate">{name.slice(cut)}</span>
                  </span>
                  <span className="text-right text-xs tabular-nums">{commits.toLocaleString()}</span>
                  <RankBar value={commits} max={most} color="var(--series-1)" />
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </Section>
  );
}

const PEOPLE = 6;

const plural = (value: number, one: string) => `${value.toLocaleString()} ${one}${value === 1 ? "" : "s"}`;

/** Who worked on the repo, each with their own small plot on one shared scale. */
function PeopleSection({
  people,
  buckets,
  commits,
  onPick,
}: {
  people: PersonStats[];
  buckets: InsightRange[];
  /** Whether the plots count commits; without a clone they count everything a person did. */
  commits: boolean;
  onPick: (who: string) => void;
}) {
  const [all, setAll] = useState(false);
  // one call with every number of everyone is more arguments than a call can take in a repo of thousands
  const max = people.reduce((most, { series }) => Math.max(most, ...series), 1);
  return (
    <Section
      title={
        <>
          People <span className="font-normal text-muted-foreground tabular-nums">{people.length}</span>
        </>
      }
      aside={
        people.length > PEOPLE && (
          <Button
            variant="outline"
            size="sm"
            className="pointer-coarse:h-11"
            aria-expanded={all}
            onClick={() => setAll(!all)}
          >
            {all ? "Show fewer" : `Show all ${people.length}`}
          </Button>
        )
      }
    >
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {people.slice(0, all ? undefined : PEOPLE).map(({ person, counts, additions, deletions, series }) => {
          const did = [
            [counts["pull-opened"], "PR"],
            [counts.review, "review"],
            [counts["issue-opened"], "issue"],
            [counts.comment + counts["review-comment"], "comment"],
          ] as const;
          const rest = did.filter(([value]) => value > 0).map(([value, name]) => plural(value, name));
          return (
            <li key={person.key} className="min-w-0">
              <button
                type="button"
                onClick={() => onPick(person.key)}
                className="w-full cursor-pointer space-y-3 rounded-lg border bg-card p-4 text-left outline-none hover:bg-muted/60 max-sm:p-3 focus-visible:ring-2 focus-visible:ring-foreground"
              >
                <span className="flex items-center gap-2.5">
                  <Avatar person={person} className="size-8" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{person.name}</span>
                    {person.login && person.login !== person.name && (
                      <span className="block truncate text-xs text-muted-foreground">{person.login}</span>
                    )}
                  </span>
                  {commits && (
                    <span className="text-right text-xs whitespace-nowrap tabular-nums">
                      <span className="block text-sm font-medium">{plural(counts.commit, "commit")}</span>
                      {additions + deletions > 0 && <LineCounts additions={additions} deletions={deletions} />}
                    </span>
                  )}
                </span>
                <Sparkbars
                  values={series}
                  max={max}
                  label={`${commits ? "Commits" : "Activity"} over ${buckets.length} steps, at most ${Math.max(0, ...series)} in one`}
                />
                <span
                  className={cn(
                    "block h-4 truncate text-xs text-muted-foreground",
                    rest.length === 0 && "max-sm:hidden",
                  )}
                >
                  {rest.join(", ")}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

/**
 * The cards and plots above the activity timeline: how much of each kind the user did in the range,
 * the lines their commits changed, and the same counts per day (per hour for a single day) and per
 * repo. Plain SVG with a hover breakdown; no chart library.
 */

import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { ACTIVITY_KINDS, type ActivityBar, type ActivitySummary } from "../../shared/activity.ts";
import type { ActivityKind } from "../../shared/types.ts";

/** Fixed series order, the same in every plot and the legend. */
const SERIES: Record<ActivityKind, string> = {
  commit: "var(--series-1)",
  "pull-opened": "var(--series-2)",
  "pull-merged": "var(--series-3)",
  review: "var(--series-4)",
  "issue-opened": "var(--series-5)",
  "issue-closed": "var(--series-6)",
};

const KIND_LABEL: Record<ActivityKind, string> = {
  commit: "Commits",
  "pull-opened": "PRs opened",
  "pull-merged": "PRs merged",
  review: "PRs reviewed",
  "issue-opened": "Issues opened",
  "issue-closed": "Issues closed",
};

/** Surface gap between touching segments, and the rounding of a bar's free end, in px. */
const GAP = 2;
const RADIUS = 4;

const number = (value: number) => value.toLocaleString();

/** The width of an element as it resizes; `fallback` until it is measured, and when rendered on the server. */
export function useWidth(fallback: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => entry && setWidth(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

/** Where each kind's segment starts and how long it is along the bar, baseline first, with a gap after all but the last. */
function segments(
  bar: ActivityBar,
  scale: number,
): { kind: ActivityKind; start: number; size: number; last: boolean }[] {
  const present = ACTIVITY_KINDS.filter((kind) => bar.counts[kind] > 0);
  let start = 0;
  return present.map((kind, index) => {
    const length = bar.counts[kind] * scale;
    const last = index === present.length - 1;
    const segment = { kind, start, size: Math.max(1, last ? length : length - GAP), last };
    start += length;
    return segment;
  });
}

/** A rectangle with its free end rounded: the top of an upright bar, the right of a lying one. */
export function barPath(x: number, y: number, width: number, height: number, end: "top" | "right" | null): string {
  if (end === "top") {
    const r = Math.min(RADIUS, width / 2, height);
    return `M${x},${y + height}V${y + r}Q${x},${y} ${x + r},${y}H${x + width - r}Q${x + width},${y} ${x + width},${y + r}V${y + height}Z`;
  }
  if (end === "right") {
    const r = Math.min(RADIUS, height / 2, width);
    return `M${x},${y}H${x + width - r}Q${x + width},${y} ${x + width},${y + r}V${y + height - r}Q${x + width},${y + height} ${x + width - r},${y + height}H${x}Z`;
  }
  return `M${x},${y}h${width}v${height}h${-width}Z`;
}

function Swatch({ kind }: { kind: ActivityKind }) {
  return <span className="size-2.5 shrink-0 rounded-sm" style={{ background: SERIES[kind] }} />;
}

/** A bar in words, for a screen reader: its title and the count of each kind in it. */
function describe(title: string, bar: ActivityBar): string {
  const parts = ACTIVITY_KINDS.filter((kind) => bar.counts[kind] > 0).map(
    (kind) => `${KIND_LABEL[kind]} ${bar.counts[kind]}`,
  );
  return `${title}: ${parts.length > 0 ? parts.join(", ") : "nothing"}`;
}

/** The kinds in a bar with their counts, for a hover tooltip; its wrapper must not take the pointer, or the tooltip flickers. */
function Breakdown({ title, bar }: { title: string; bar: ActivityBar }) {
  return (
    <div className="min-w-36 space-y-1 rounded-md border bg-popover px-2.5 py-2 text-xs text-popover-foreground shadow-md">
      <div className="font-medium">{title}</div>
      {bar.total === 0 ? (
        <div className="text-muted-foreground">Nothing</div>
      ) : (
        ACTIVITY_KINDS.filter((kind) => bar.counts[kind] > 0).map((kind) => (
          <div key={kind} className="flex items-center gap-1.5">
            <Swatch kind={kind} />
            <span className="text-muted-foreground">{KIND_LABEL[kind]}</span>
            <span className="ml-auto pl-3 tabular-nums">{number(bar.counts[kind])}</span>
          </div>
        ))
      )}
    </div>
  );
}

function Card({ label, value, note }: { label: string; value: ReactNode; note?: string }) {
  return (
    <div className="rounded-lg border bg-card px-3 py-2">
      <div className="truncate text-xs text-muted-foreground">{label}</div>
      <div className="text-lg font-semibold tabular-nums">{value}</div>
      {note && <div className="truncate text-xs text-muted-foreground">{note}</div>}
    </div>
  );
}

const HEIGHT = 150;
const TOP = 8;
const BOTTOM = 18;
const LEFT = 28;
/** A bar takes this share of its slot, up to MAX_BAR px, leaving the rest as space between bars. */
const BAR_SHARE = 0.7;
const MAX_BAR = 80;

/** Round axis ticks from 0 past `max`, about three steps of 1, 2 or 5 times a power of ten, never below 1. */
export function niceTicks(max: number): number[] {
  const rough = max / 3;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = Math.max(1, [1, 2, 5, 10].map((factor) => factor * power).find((candidate) => candidate >= rough) ?? 1);
  const top = Math.max(step, Math.ceil(max / step) * step);
  return Array.from({ length: top / step + 1 }, (_, index) => index * step);
}

/** Upright bars stacked by kind, one per day or per hour, with a breakdown on hover. */
function TimelinePlot({ summary }: { summary: ActivitySummary }) {
  const [ref, width] = useWidth(600);
  const [hover, setHover] = useState<number | null>(null);
  const bars = summary.timeline;
  const ticks = niceTicks(Math.max(1, ...bars.map((bar) => bar.total)));
  const max = ticks.at(-1) ?? 1;
  const plotWidth = Math.max(0, width - LEFT);
  const plotHeight = HEIGHT - TOP - BOTTOM;
  const slot = plotWidth / Math.max(1, bars.length);
  const barWidth = Math.max(2, Math.min(slot * BAR_SHARE, slot - GAP, MAX_BAR));
  const scale = plotHeight / max;
  // label as many bars as fit, about one per 44px
  const every = Math.ceil(bars.length / Math.max(1, Math.floor(plotWidth / 44)));
  const day = (key: string) => new Date(`${key}T12:00:00`);
  const tick = (bar: ActivityBar) =>
    summary.unit === "hour"
      ? bar.key
      : day(bar.key).toLocaleDateString(
          undefined,
          bars.length <= 7 ? { weekday: "short", day: "numeric" } : { month: "short", day: "numeric" },
        );
  const title = (bar: ActivityBar) =>
    summary.unit === "hour"
      ? `${bar.key}:00 to ${bar.key}:59`
      : day(bar.key).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
  const hovered = hover === null ? undefined : bars[hover];

  return (
    <div ref={ref} className="relative">
      <svg
        width={width}
        height={HEIGHT}
        role="img"
        aria-label={`Activity per ${summary.unit}`}
        className="block"
        // the hover target is the whole column under the pointer, bigger than its bar
        onMouseMove={(event) => {
          const x = event.clientX - event.currentTarget.getBoundingClientRect().left - LEFT;
          const index = Math.floor(x / slot);
          setHover(x >= 0 && index < bars.length ? index : null);
        }}
        onMouseLeave={() => setHover(null)}
      >
        {ticks.map((value) => {
          const y = TOP + plotHeight - value * scale;
          return (
            <g key={value}>
              <line x1={LEFT} x2={width} y1={y} y2={y} stroke="var(--border)" />
              <text
                x={LEFT - 6}
                y={y}
                textAnchor="end"
                dominantBaseline="middle"
                fontSize={10}
                fill="var(--muted-foreground)"
              >
                {value}
              </text>
            </g>
          );
        })}
        {hover !== null && (
          <rect x={LEFT + hover * slot} y={TOP} width={slot} height={plotHeight} fill="var(--muted)" />
        )}
        {bars.map((bar, index) => {
          const x = LEFT + index * slot + (slot - barWidth) / 2;
          return (
            <g key={bar.key}>
              {segments(bar, scale).map(({ kind, start, size, last }) => (
                <path
                  key={kind}
                  d={barPath(x, TOP + plotHeight - start - size, barWidth, size, last ? "top" : null)}
                  fill={SERIES[kind]}
                />
              ))}
              {index % every === 0 && (
                <text
                  x={LEFT + (index + 0.5) * slot}
                  y={HEIGHT - 4}
                  textAnchor="middle"
                  fontSize={10}
                  fill="var(--muted-foreground)"
                >
                  {tick(bar)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      {hovered && hover !== null && (
        <div
          className="pointer-events-none absolute top-0 z-10"
          style={{
            left: Math.min(Math.max(LEFT + (hover + 0.5) * slot, 80), width - 80),
            transform: "translateX(-50%)",
          }}
        >
          <Breakdown title={title(hovered)} bar={hovered} />
        </div>
      )}
    </div>
  );
}

const ROW = 14;

/** Lying bars stacked by kind, one per repo, with the total at the end and a breakdown on hover. */
function RepoPlot({ repos }: { repos: ActivityBar[] }) {
  const [ref, width] = useWidth(240);
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...repos.map((repo) => repo.total));
  const scale = Math.max(0, width) / max;
  return (
    <div className="grid grid-cols-[minmax(0,10rem)_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1.5">
      {/* measures the bar column */}
      <div ref={ref} className="col-start-2 h-0" />
      {repos.map((repo, index) => (
        <Fragment key={repo.key}>
          <div className="col-start-1 truncate text-xs" title={repo.key}>
            {repo.key}
          </div>
          <div className="relative">
            {/* the hover target is the whole column, bigger than the bar */}
            <svg
              width={width}
              height={ROW}
              className="block"
              role="img"
              aria-label={describe(repo.key, repo)}
              onMouseEnter={() => setHover(index)}
              onMouseLeave={() => setHover(null)}
            >
              {segments(repo, scale).map(({ kind, start, size, last }) => (
                <path key={kind} d={barPath(start, 0, size, ROW, last ? "right" : null)} fill={SERIES[kind]} />
              ))}
            </svg>
            {hover === index && (
              <div className="pointer-events-none absolute top-full left-0 z-10 mt-1">
                <Breakdown title={repo.key} bar={repo} />
              </div>
            )}
          </div>
          <div className="text-right text-xs tabular-nums text-muted-foreground">{number(repo.total)}</div>
        </Fragment>
      ))}
    </div>
  );
}

/**
 * Cards with the totals of the range and plots of the same counts over time and by repo.
 * `github` is false when GitHub could not be read, so its cards show "-" rather than a zero.
 */
export function ActivitySummaryPanel({ summary, github }: { summary: ActivitySummary; github: boolean }) {
  const { counts } = summary;
  const remote = (value: number) => (github ? number(value) : "-");
  const unread = github ? undefined : "GitHub not read";
  return (
    <section aria-label="Summary" className="space-y-3">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
        <Card label="Commits" value={number(counts.commit)} note={`${number(summary.pushed)} pushed`} />
        <Card
          label="Lines changed"
          value={
            <>
              <span className="text-ok">+{number(summary.additions)}</span>{" "}
              <span className="text-bad">-{number(summary.deletions)}</span>
            </>
          }
          note="in your commits"
        />
        <Card label="PRs opened" value={remote(counts["pull-opened"])} note={unread} />
        <Card label="PRs merged" value={remote(counts["pull-merged"])} note={unread} />
        <Card label="PRs reviewed" value={remote(counts.review)} note={unread ?? "updated in range"} />
        <Card label="Issues opened" value={remote(counts["issue-opened"])} note={unread} />
        <Card label="Issues closed" value={remote(counts["issue-closed"])} note={unread ?? "you were involved"} />
      </div>
      <div className="space-y-3 rounded-lg border bg-card p-3">
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {ACTIVITY_KINDS.map((kind) => (
            <span key={kind} className="flex items-center gap-1.5">
              <Swatch kind={kind} /> {KIND_LABEL[kind]}
            </span>
          ))}
        </div>
        <div className="grid gap-4 lg:grid-cols-[3fr_2fr]">
          <div className="min-w-0 space-y-1">
            <h3 className="text-xs font-medium text-muted-foreground">Per {summary.unit}</h3>
            <TimelinePlot summary={summary} />
          </div>
          <div className="min-w-0 space-y-1">
            <h3 className="text-xs font-medium text-muted-foreground">By repo</h3>
            <RepoPlot repos={summary.repos} />
          </div>
        </div>
      </div>
    </section>
  );
}

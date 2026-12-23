/** The plots of the Insights tab: plain SVG and grids, worked by pointer or keyboard; no chart library. */

import {
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { InsightRange, InsightUnit } from "../../shared/insights.ts";
import { barPath, niceTicks, useWidth } from "./ActivitySummary.tsx";

const COMPACT = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });

/** A count in full, or shortened (12.3K) from ten thousand on. */
export function count(value: number): string {
  return Math.abs(value) < 10_000 ? value.toLocaleString() : COMPACT.format(value);
}

/** A stretch of days in words: one day, or its first and last. */
export function rangeLabel({ from, to }: InsightRange): string {
  const last = to - 1;
  const year = new Date(from).getFullYear() !== new Date().getFullYear();
  const day = (at: number) =>
    new Date(at).toLocaleDateString(undefined, {
      day: "numeric",
      month: "short",
      ...(year ? { year: "numeric" } : {}),
    });
  return day(from) === day(last) ? day(from) : `${day(from)} to ${day(last)}`;
}

/**
 * The keys of a group of buttons with one tab stop: the arrows move `across` (left and right) and
 * `down` (up and down) buttons at a time. The buttons carry `data-cell`.
 */
function moveCells(event: KeyboardEvent<HTMLElement>, across: number, down: number): void {
  const step = { ArrowRight: across, ArrowLeft: -across, ArrowDown: down, ArrowUp: -down }[event.key];
  if (!step) return;
  const cells = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-cell]")];
  const next = cells[cells.indexOf(document.activeElement as HTMLElement) + step];
  event.preventDefault();
  next?.focus();
}

// below the `sm` of Tailwind
const NARROW = "(width < 40rem)";

/** True while the window is as narrow as a phone. */
export function useNarrow(): boolean {
  return useSyncExternalStore(
    (changed) => {
      const media = window.matchMedia(NARROW);
      media.addEventListener("change", changed);
      return () => media.removeEventListener("change", changed);
    },
    () => window.matchMedia(NARROW).matches,
    () => false,
  );
}

/** How far a finger goes sideways before it reads the cells it passes, in px. */
const DRAG = 8;

/**
 * Which of a group of `data-cell` buttons is pointed at, and which one Tab stops at.
 *
 * A mouse points by hovering and opens with a click. A finger cannot hover, so its first tap only
 * points and a second one on the same cell opens it; with `drag` it also points at the cells it is
 * drawn across. What a finger pointed at stays so until a tap outside `box`.
 */
function usePointed({ across, down, drag }: { across: number; down: number; drag: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<number | null>(null);
  const [stop, setStop] = useState<number | null>(null);
  /** The finger that pressed last: where, and whether its tap opens the cell; null after a mouse or a key. */
  const finger = useRef<{ x: number; opens: boolean } | null>(null);
  const cellAt = (event: MouseEvent<HTMLElement>) => {
    const cell = document.elementFromPoint(event.clientX, event.clientY)?.closest("[data-cell]");
    const index = cell ? [...event.currentTarget.querySelectorAll("[data-cell]")].indexOf(cell) : -1;
    return index === -1 ? null : index;
  };
  const leave = () => {
    if (!finger.current) setActive(null);
  };

  useEffect(() => {
    if (active === null) return;
    const outside = (event: Event) => {
      if (!box.current?.contains(event.target as Node)) setActive(null);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [active]);

  return {
    box,
    active,
    stop,
    leave,
    point: (index: number, focus: boolean) => {
      setActive(index);
      if (focus) setStop(index);
    },
    /** For the element around the cells. */
    group: {
      // sideways is for reading; up and down still scrolls the page, and two fingers zoom it
      style: drag ? { touchAction: "pan-y pinch-zoom" } : undefined,
      onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
        finger.current = null;
        moveCells(event, across, down);
      },
      onMouseLeave: leave,
      onPointerDown: (event: PointerEvent<HTMLElement>) => {
        const cell = cellAt(event);
        finger.current =
          event.pointerType === "touch" ? { x: event.clientX, opens: cell !== null && cell === active } : null;
      },
      onPointerMove: (event: PointerEvent<HTMLElement>) => {
        // a mouse took over from the finger, so leaving clears again
        if (event.pointerType !== "touch") finger.current = null;
        if (!drag || !finger.current || Math.abs(event.clientX - finger.current.x) < DRAG) return;
        finger.current.opens = false;
        const cell = cellAt(event);
        if (cell !== null) setActive(cell);
      },
      onClickCapture: (event: MouseEvent<HTMLElement>) => {
        if (!finger.current || finger.current.opens) return;
        event.stopPropagation();
        setActive(cellAt(event));
      },
    },
  };
}

/** Opens the list of what a finger pointed at; a mouse clicks the thing itself. */
function ShowList({ onClick }: { onClick: () => void }) {
  return (
    <Button variant="outline" size="sm" className="hidden h-11 pointer-coarse:inline-flex" onClick={onClick}>
      Show list
    </Button>
  );
}

/** One measure of a plot, a value per bucket. */
export interface PlotSeries {
  key: string;
  label: string;
  color: string;
  values: number[];
}

const HEIGHT = 230;
const TOP = 22;
const BOTTOM = 20;
const GAP = 2;
const MAX_BAR = 32;

/**
 * Bars over time, the series stacked, with `down` below the line when given. A faint silhouette
 * behind them shows the period before, and a hairline each release. A bucket opens with `onPick`.
 * What is pointed at is told beside it, or below the plot on a touch screen, where a finger would cover it.
 */
export function InsightPlot({
  label,
  buckets,
  unit,
  up,
  down,
  previous,
  releases,
  onPick,
}: {
  /** What is plotted, for screen readers. */
  label: string;
  buckets: InsightRange[];
  unit: InsightUnit;
  up: PlotSeries[];
  down?: PlotSeries;
  /** The totals of the period before, lined up with `buckets`. */
  previous?: { up: number[]; down?: number[] };
  releases: { tag: string; at: number }[];
  onPick: (bucket: InsightRange) => void;
}) {
  const id = useId();
  const [ref, width] = useWidth(900);
  const { box, active, stop, leave, point, group } = usePointed({ across: 1, down: 1, drag: true });
  // a phone is read at arm's length, with room for less
  const small = width < 480;
  const fontSize = small ? 12 : 10;
  const left = small ? 32 : 40;
  const total = (index: number) => up.reduce((sum, series) => sum + (series.values[index] ?? 0), 0);
  const highest = Math.max(1, ...buckets.map((_, index) => total(index)), ...(previous?.up ?? []));
  const lowest = Math.max(0, ...(down?.values ?? []), ...(previous?.down ?? []));
  const ticks = niceTicks(highest + lowest);
  const step = ticks[1] ?? 1;
  // whole steps on both sides of the line
  const above = Math.ceil(highest / step);
  const below = Math.ceil(lowest / step);
  const plotWidth = Math.max(0, width - left);
  const plotHeight = HEIGHT - TOP - BOTTOM;
  const scale = plotHeight / ((above + below) * step);
  const base = TOP + above * step * scale;
  const slot = plotWidth / Math.max(1, buckets.length);
  const barWidth = Math.max(1, Math.min(slot * 0.7, MAX_BAR));
  const fitting = Math.max(1, Math.ceil(buckets.length / Math.max(1, Math.floor(plotWidth / 64))));
  // many days are named by whole weeks
  const every = unit === "day" && fitting > 3 ? Math.ceil(fitting / 7) * 7 : fitting;
  const tick = ({ from }: InsightRange) =>
    new Date(from).toLocaleDateString(
      undefined,
      unit === "month" || unit === "quarter" ? { month: "short", year: "2-digit" } : { day: "numeric", month: "short" },
    );
  /** The outline of the period before and its top edge; `side` is -1 above the line and 1 below it. */
  const before = (values: number[], side: 1 | -1) => {
    const steps = values.map((value, index) => ({
      value,
      y: base + side * value * scale,
      from: left + index * slot,
      to: left + (index + 1) * slot,
    }));
    return (
      <g fill="var(--muted-foreground)">
        <path opacity={0.12} d={`M${left},${base}${steps.map(({ y, to }) => `V${y}H${to}`).join("")}V${base}Z`} />
        {/* without the upright parts, which would be louder than the bars in front */}
        <path
          fill="none"
          stroke="var(--muted-foreground)"
          opacity={0.35}
          d={steps.map(({ value, y, from, to }) => (value > 0 ? `M${from},${y}H${to}` : "")).join("")}
        />
      </g>
    );
  };

  // newest first, as its name matters most; the ones too close to a name already set go unnamed
  let nameFrom = Number.POSITIVE_INFINITY;
  const marks = releases.flatMap(({ tag, at }) => {
    const index = buckets.findIndex(({ from, to }) => at >= from && at < to);
    const bucket = buckets[index];
    if (!bucket) return [];
    const x = left + (index + (at - bucket.from) / (bucket.to - bucket.from)) * slot;
    const size = tag.length * fontSize * 0.6 + 8;
    const start = Math.min(Math.max(x - size / 2, left), width - size);
    const named = start + size <= nameFrom;
    if (named) nameFrom = start;
    else if (small) return [];
    return [{ tag, at, x, name: named ? start + size / 2 : null }];
  });

  const shown = active === null ? undefined : buckets[active];
  const inBucket = shown ? releases.filter(({ at }) => at >= shown.from && at < shown.to) : [];
  const rows = [...up, ...(down ? [down] : [])];
  const readout = shown && active !== null && (
    <>
      <div className="font-medium">{rangeLabel(shown)}</div>
      <div className="space-y-1 pointer-coarse:flex pointer-coarse:flex-wrap pointer-coarse:gap-x-3 pointer-coarse:gap-y-1 pointer-coarse:space-y-0">
        {rows.map((series) => (
          <PlotRow key={series.key} color={series.color} value={series.values[active] ?? 0} label={series.label} />
        ))}
        {previous && (
          <PlotRow
            color="var(--muted-foreground)"
            value={(previous.up[active] ?? 0) + (previous.down?.[active] ?? 0)}
            label="period before"
          />
        )}
      </div>
      {inBucket.length > 0 && (
        <div className="text-muted-foreground">
          Released{" "}
          {inBucket
            .slice(0, 4)
            .map(({ tag }) => tag)
            .join(", ")}
          {inBucket.length > 4 && ` and ${inBucket.length - 4} more`}
        </div>
      )}
    </>
  );

  return (
    <div ref={box}>
      <div ref={ref} className="relative" style={{ height: HEIGHT }}>
        <svg width={width} height={HEIGHT} aria-hidden="true" className="absolute inset-0 block">
          <defs>
            {rows.map(({ key, color }, index) => (
              <linearGradient key={key} id={`${id}${index}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopColor={color} />
                <stop offset="1" stopColor={`color-mix(in oklab, ${color} 68%, var(--card))`} />
              </linearGradient>
            ))}
          </defs>
          {Array.from({ length: above + below + 1 }, (_, index) => {
            const value = (above - index) * step;
            const y = base - value * scale;
            return (
              <g key={value}>
                <line
                  x1={left}
                  x2={width}
                  y1={y}
                  y2={y}
                  stroke={value === 0 ? "var(--muted-foreground)" : "var(--border)"}
                  strokeDasharray={value === 0 ? undefined : "2 4"}
                  opacity={value === 0 ? 0.5 : 1}
                />
                <text
                  x={left - 6}
                  y={y}
                  textAnchor="end"
                  dominantBaseline="middle"
                  fontSize={fontSize}
                  fill="var(--muted-foreground)"
                >
                  {COMPACT.format(Math.abs(value))}
                </text>
              </g>
            );
          })}
          {active !== null && (
            <rect x={left + active * slot} y={TOP} width={slot} height={plotHeight} rx={3} fill="var(--muted)" />
          )}
          {previous && before(previous.up, -1)}
          {previous?.down && before(previous.down, 1)}
          {marks.map(({ tag, at, x, name }) => (
            // behind the bars; one without room for its name is only a tick, so many releases stay readable
            <g key={`${tag}:${at}`}>
              <line
                x1={x}
                x2={x}
                y1={TOP - 5}
                y2={name === null ? TOP : TOP + plotHeight}
                stroke="var(--foreground)"
                opacity={name === null ? 0.3 : 0.16}
              />
              {name !== null && (
                <text x={name} y={12} textAnchor="middle" fontSize={fontSize} fill="var(--foreground)">
                  {tag}
                </text>
              )}
            </g>
          ))}
          {buckets.map((bucket, index) => {
            const x = left + index * slot + (slot - barWidth) / 2;
            const present = up.filter((series) => (series.values[index] ?? 0) > 0);
            let start = 0;
            const under = (down?.values[index] ?? 0) * scale;
            return (
              <g key={bucket.from}>
                <g
                  opacity={active === null || active === index ? 1 : 0.45}
                  className="transition-opacity motion-reduce:transition-none"
                >
                  {present.map((series, place) => {
                    const length = (series.values[index] ?? 0) * scale;
                    const last = place === present.length - 1;
                    const size = Math.max(1, last ? length : length - GAP);
                    const y = base - start - size;
                    start += length;
                    return (
                      <path
                        key={series.key}
                        d={barPath(x, y, barWidth, size, last ? "top" : null)}
                        fill={`url(#${id}${up.indexOf(series)})`}
                      />
                    );
                  })}
                  {down && under > 0 && (
                    <path
                      d={barPath(x, 0, barWidth, Math.max(1, under), "top")}
                      // the same bar hanging from the line
                      transform={`translate(0 ${base + GAP + Math.max(1, under)}) scale(1 -1)`}
                      fill={`url(#${id}${up.length})`}
                    />
                  )}
                </g>
                {index % every === 0 && (
                  <text
                    // the last one stays inside the plot
                    x={Math.min(left + (index + 0.5) * slot, width - 20)}
                    y={HEIGHT - 5}
                    textAnchor="middle"
                    fontSize={fontSize}
                    fill="var(--muted-foreground)"
                  >
                    {tick(bucket)}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
        {/* a button over each bucket, bigger than its bar, so the plot works by pointer, keyboard and screen reader */}
        <fieldset
          aria-label={`${label} per ${unit}`}
          className="absolute flex"
          {...group}
          style={{ ...group.style, left, right: 0, top: 0, bottom: 0 }}
        >
          {buckets.map((bucket, index) => (
            <button
              key={bucket.from}
              type="button"
              data-cell
              tabIndex={index === (stop ?? buckets.length - 1) ? 0 : -1}
              className="min-w-0 flex-1 cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-foreground focus-visible:ring-inset"
              aria-label={`${rangeLabel(bucket)}: ${rows.map((series) => `${series.label} ${series.values[index] ?? 0}`).join(", ")}`}
              onMouseEnter={() => point(index, false)}
              onFocus={() => point(index, true)}
              onBlur={leave}
              onClick={() => onPick(bucket)}
            />
          ))}
        </fieldset>
        {shown && active !== null && (
          <div
            className="pointer-events-none absolute z-10 max-w-64 min-w-40 space-y-1 rounded-md border bg-popover px-2.5 py-2 text-xs text-popover-foreground shadow-md pointer-coarse:hidden"
            style={{
              top: TOP,
              // beside the bucket, so it never covers the bar it is about
              ...(left + (active + 0.5) * slot > width / 2
                ? { right: width - left - active * slot + 6 }
                : { left: left + (active + 1) * slot + 6 }),
            }}
          >
            {readout}
          </div>
        )}
      </div>
      <div className="hidden min-h-18 items-center gap-3 border-t pt-3 text-xs pointer-coarse:flex">
        {readout ? (
          <div className="min-w-0 flex-1 space-y-1">{readout}</div>
        ) : (
          <p className="text-muted-foreground">Tap a bar or drag across the plot to read it.</p>
        )}
        {shown && active !== null && rows.some((series) => series.values[active]) && (
          <ShowList onClick={() => onPick(shown)} />
        )}
      </div>
    </div>
  );
}

function PlotRow({ color, value, label }: { color: string; value: number; label: string }) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="h-0.5 w-2.5 shrink-0 rounded-full" style={{ background: color }} />
      <span className="font-medium tabular-nums">{value.toLocaleString()}</span>
      <span className="text-muted-foreground">{label}</span>
    </div>
  );
}

/** A row of thin bars without axes; `max` is shared by the ones it is compared with. */
export function Sparkbars({ values, max, label }: { values: number[]; max: number; label: string }) {
  return (
    <div role="img" aria-label={label} className="flex h-9 items-end gap-px border-b">
      {values.map((value, index) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: a bar is its place in time
          key={index}
          className="min-w-0 max-w-6 flex-1 rounded-t-[2px]"
          style={{
            height: value > 0 ? `max(2px, ${(value / Math.max(1, max)) * 100}%)` : 0,
            background: "var(--series-1)",
          }}
        />
      ))}
    </div>
  );
}

/** The fills of a heat map: nothing, then four steps of the colour of commits. */
const HEAT = [
  "var(--muted)",
  "color-mix(in oklab, var(--series-1) 30%, var(--card))",
  "color-mix(in oklab, var(--series-1) 52%, var(--card))",
  "color-mix(in oklab, var(--series-1) 76%, var(--card))",
  "var(--series-1)",
];

/** The step of HEAT each count takes: 0 for none, then by the quarter of the counts it falls in. */
export function heatLevel(counts: number[]): (value: number) => number {
  const sorted = counts.filter((value) => value > 0).sort((a, b) => a - b);
  const quarter = (part: number) => sorted[Math.floor((sorted.length - 1) * part)] ?? 0;
  const limits = [quarter(0.25), quarter(0.5), quarter(0.75)];
  return (value) => (value <= 0 ? 0 : 1 + limits.filter((limit) => value > limit).length);
}

function HeatLegend() {
  return (
    <span className="flex items-center gap-1 text-xs text-muted-foreground">
      Less
      {HEAT.map((fill) => (
        <span key={fill} className="size-2.5 rounded-[2px]" style={{ background: fill }} />
      ))}
      More
    </span>
  );
}

/** A heat map with its title, and the cell pointed at in words where the legend was. */
function HeatPanel({
  box,
  title,
  readout,
  note,
  onOpen,
  children,
}: {
  box: RefObject<HTMLDivElement | null>;
  title: string;
  readout: string | null;
  /** What stands out, below the map. */
  note: string | null;
  /** Open the cell pointed at; null when it has nothing to show. */
  onOpen: (() => void) | null;
  children: ReactNode;
}) {
  return (
    <div ref={box} className="min-w-0 space-y-3 rounded-lg border bg-card p-4 max-sm:p-3">
      <div className="flex h-5 items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{title}</h3>
        {readout ? <span className="text-xs tabular-nums">{readout}</span> : <HeatLegend />}
      </div>
      {children}
      <div className="flex items-center text-xs text-muted-foreground pointer-coarse:min-h-11">
        {note && <p className={cn(onOpen && "pointer-coarse:hidden")}>{note}</p>}
        {onOpen && <ShowList onClick={onOpen} />}
      </div>
    </div>
  );
}

/** A cell of a heat map; one that counts nothing can be pointed at, but opens nothing. */
function HeatCell({
  label,
  level,
  active,
  stop,
  onPoint,
  onLeave,
  onPick,
  className,
}: {
  label: string;
  level: number;
  /** Whether this is the cell pointed at. */
  active: boolean;
  /** Whether Tab stops at this cell of the map. */
  stop: boolean;
  onPoint: (focus: boolean) => void;
  onLeave: () => void;
  onPick: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      data-cell
      tabIndex={stop ? 0 : -1}
      aria-label={label}
      aria-disabled={level === 0}
      className={cn(
        "aspect-square min-w-0 rounded-[3px] outline-none focus-visible:ring-2 focus-visible:ring-foreground",
        active && "ring-1 ring-foreground",
        level > 0 && "cursor-pointer",
        className,
      )}
      style={{ background: HEAT[level] }}
      onMouseEnter={() => onPoint(false)}
      onFocus={() => onPoint(true)}
      onBlur={onLeave}
      onClick={() => level > 0 && onPick()}
    />
  );
}

const commits = (value: number) => `${value.toLocaleString()} ${value === 1 ? "commit" : "commits"}`;

/** Scroll a box that is too narrow to its end, where the latest days are. */
function showLatest(box: HTMLElement | null): void {
  if (box) box.scrollLeft = box.scrollWidth;
}

/** The last year of commits, a column per week and a cell per day; a day with commits opens with `onPick`. */
export function CommitCalendar({
  weeks,
  onPick,
}: {
  weeks: { day: string; from: number; count: number }[][];
  onPick: (range: InsightRange) => void;
}) {
  // sideways scrolls the map where it is too narrow, so a finger only taps
  const { box, active, stop, leave, point, group } = usePointed({ across: 7, down: 1, drag: false });
  const days = weeks.flat();
  const level = heatLevel(days.map((day) => day.count));
  const words = (day: { from: number; count: number }) =>
    `${new Date(day.from).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" })}: ${commits(day.count)}`;
  const shown = active === null ? undefined : days[active];
  const busiest = days.reduce((best, day) => (day.count > best.count ? day : best), { from: 0, count: 0 });
  const worked = days.filter((day) => day.count > 0).length;
  const pick = (day: { from: number }) => {
    const end = new Date(day.from);
    end.setDate(end.getDate() + 1);
    onPick({ from: day.from, to: end.getTime() });
  };
  return (
    <HeatPanel
      box={box}
      title="Commits by day"
      readout={shown ? words(shown) : null}
      note={worked > 0 ? `On ${worked.toLocaleString()} days of the past year, most on ${words(busiest)}.` : null}
      onOpen={shown && shown.count > 0 ? () => pick(shown) : null}
    >
      <div ref={showLatest} className="overflow-x-auto pb-1">
        <div className="min-w-[36rem] space-y-1 max-sm:min-w-[56rem]">
          <div className="grid grid-cols-[repeat(53,minmax(0,1fr))] text-[10px] max-sm:text-xs text-muted-foreground">
            {weeks.map((week, index) => {
              const month = (days: typeof week | undefined) => (days?.[0] ? new Date(days[0].from).getMonth() : -1);
              // the last column has no room for a name
              const starts = index < 51 && month(week) !== month(weeks[index - 1]);
              return (
                <span key={week[0]?.day} className="h-3.5 overflow-visible max-sm:h-4.5 whitespace-nowrap">
                  {starts && index !== 0 && week[0]
                    ? new Date(week[0].from).toLocaleDateString(undefined, { month: "short" })
                    : ""}
                </span>
              );
            })}
          </div>
          <fieldset
            aria-label="Commits per day"
            className="grid grid-flow-col grid-cols-[repeat(53,minmax(0,1fr))] grid-rows-7 gap-[3px] p-px"
            {...group}
          >
            {days.map((day, index) => (
              <HeatCell
                key={day.day}
                label={words(day)}
                level={level(day.count)}
                active={index === active}
                stop={index === (stop ?? days.length - 1)}
                onPoint={(focus) => point(index, focus)}
                onLeave={leave}
                onPick={() => pick(day)}
              />
            ))}
          </fieldset>
        </div>
      </div>
    </HeatPanel>
  );
}

// 1 January 2024 was a Monday
const WEEKDAYS = Array.from({ length: 7 }, (_, day) => new Date(2024, 0, 1 + day));
const HOURS = Array.from({ length: 24 }, (_, hour) => hour);

/** An hour of the week in words; Monday is day 0. */
export const hourLabel = (day: number, hour: number) =>
  `${WEEKDAYS[day]?.toLocaleDateString(undefined, { weekday: "long" })} at ${hour}:00`;

/** Commits by weekday and hour, by the clock of whoever wrote them; an hour with commits opens with `onPick`. */
export function HourGrid({ hours, onPick }: { hours: number[][]; onPick: (day: number, hour: number) => void }) {
  const { box, active, stop, leave, point, group } = usePointed({ across: 1, down: 24, drag: true });
  const all = hours.flat();
  const level = heatLevel(all);
  const top = Math.max(0, ...all);
  const words = (cell: number) => hourLabel(Math.floor(cell / 24), cell % 24);
  return (
    <HeatPanel
      box={box}
      title="Commits by hour"
      readout={active === null ? null : `${words(active)}: ${commits(all[active] ?? 0)}`}
      note={top > 0 ? `Most on ${words(all.indexOf(top))}, by the clock of whoever wrote the commit.` : null}
      onOpen={active !== null && all[active] ? () => onPick(Math.floor(active / 24), active % 24) : null}
    >
      <fieldset
        aria-label="Commits by weekday and hour"
        className="grid max-w-xl min-w-0 grid-cols-[2rem_repeat(24,minmax(0,1fr))] items-center gap-[3px]"
        {...group}
      >
        {hours.map((row, day) => [
          <span key={`day-${WEEKDAYS[day]?.getDate()}`} className="text-[10px] text-muted-foreground max-sm:text-xs">
            {WEEKDAYS[day]?.toLocaleDateString(undefined, { weekday: "short" })}
          </span>,
          ...HOURS.map((hour) => {
            const cell = day * 24 + hour;
            const value = row[hour] ?? 0;
            return (
              <HeatCell
                key={cell}
                label={`${words(cell)}: ${commits(value)}`}
                level={level(value)}
                active={cell === active}
                stop={cell === (stop ?? 0)}
                onPoint={(focus) => point(cell, focus)}
                onLeave={leave}
                onPick={() => onPick(day, hour)}
                // a phone is too narrow for squares a finger can hit
                className="max-sm:aspect-auto max-sm:h-6"
              />
            );
          }),
        ])}
        <span />
        {HOURS.map((hour) => (
          <span key={hour} className="text-[10px] whitespace-nowrap text-muted-foreground max-sm:text-xs">
            {hour % 6 === 0 ? `${hour}:00` : ""}
          </span>
        ))}
      </fieldset>
    </HeatPanel>
  );
}

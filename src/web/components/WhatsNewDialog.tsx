/**
 * What's new as a timeline: days down the side, and every change of the picked day beside them,
 * each with a screenshot, animation or short video when it has one (see ../whatsNew.ts).
 */

import { cn } from "cn";
import { ArrowDown, ArrowUp, Maximize2, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { releaseDay, type WhatsNewItem, type WhatsNewRelease } from "../whatsNew.ts";

/** The day a release shipped, as the browser writes dates, e.g. "Dec 6, 2026". */
export function releaseDate(id: string): string {
  const date = parseDay(id);
  return date ? date.toLocaleDateString(undefined, { dateStyle: "medium" }) : id;
}

function parseDay(id: string): Date | null {
  const date = new Date(`${releaseDay(id)}T00:00:00`);
  return Number.isNaN(date.getTime()) ? null : date;
}

export interface WhatsNewDay {
  /** YYYY-MM-DD, or the release id when it is not a date. */
  day: string;
  items: WhatsNewItem[];
  /** At least one of its releases was not seen in this browser. */
  fresh: boolean;
}

/** The releases folded into one entry per day, newest first, as they were given. */
export function whatsNewDays(releases: WhatsNewRelease[], fresh: ReadonlySet<string> = new Set()): WhatsNewDay[] {
  const days: WhatsNewDay[] = [];
  for (const release of releases) {
    const day = releaseDay(release.id);
    let entry = days.at(-1);
    if (entry?.day !== day) {
      entry = { day, items: [], fresh: false };
      days.push(entry);
    }
    entry.items.push(...release.items);
    entry.fresh ||= fresh.has(release.id);
  }
  return days;
}

/**
 * The whole history as a timeline, opened on the newest day. The days of `fresh` releases are
 * marked new. Closing it is left to `onClose`, which remembers what was seen.
 */
export function WhatsNewDialog({
  open,
  releases,
  fresh = [],
  dark,
  onClose,
}: {
  open: boolean;
  releases: WhatsNewRelease[];
  /** The releases not seen in this browser yet. */
  fresh?: WhatsNewRelease[];
  /** The page is dark, which picks the dark picture or video when there is one. */
  dark: boolean;
  onClose: () => void;
}) {
  const days = useMemo(() => whatsNewDays(releases, new Set(fresh.map((release) => release.id))), [releases, fresh]);
  const [index, setIndex] = useState(0);
  // the change whose picture or video is shown large, over the panel
  const [zoomed, setZoomed] = useState<WhatsNewItem | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const rail = useRef<HTMLDivElement>(null);
  // the thumbnail that opened the large picture, which gets the focus back when it closes
  const opener = useRef<HTMLElement | null>(null);
  const back = useRef<HTMLButtonElement>(null);
  const day = days[Math.min(index, days.length - 1)];

  // every opening starts at the newest day
  useEffect(() => {
    if (open) setIndex(0);
    opener.current = null;
    setZoomed(null);
  }, [open]);

  // the focus goes into the large picture and back to its thumbnail, once `inert` has changed
  useEffect(() => {
    if (zoomed) back.current?.focus();
    else opener.current?.focus();
  }, [zoomed]);

  // a picked day starts at its top, with its entry in view on the rail
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the day changes
  useEffect(() => {
    panel.current?.scrollTo({ top: 0 });
    rail.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [index]);

  if (!day) return null;
  const go = (next: number) => {
    opener.current = null;
    setZoomed(null);
    setIndex(Math.max(0, Math.min(days.length - 1, next)));
  };
  const zoom = (item: WhatsNewItem, from: HTMLElement) => {
    opener.current = from;
    setZoomed(item);
  };
  const unzoom = () => setZoomed(null);
  const total = days.reduce((sum, { items }) => sum + items.length, 0);
  // only the unseen releases count, not the seen ones that shipped the same day
  const freshCount = fresh.reduce((sum, release) => sum + release.items.length, 0);

  const onRailKey = (event: KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    go(index + step);
    // keep the focus on the picked day, as a list of tabs does
    requestAnimationFrame(() => rail.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus());
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        className="flex h-[min(46rem,calc(100dvh-2rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl"
        onEscapeKeyDown={(event) => {
          // Escape closes the large picture first, then the dialog
          if (zoomed) {
            event.preventDefault();
            unzoom();
          }
        }}
      >
        <div className="border-b px-4 py-4 sm:px-6">
          <DialogTitle className="text-lg font-semibold tracking-tight">What's new</DialogTitle>
          <DialogDescription className="mt-0.5 text-sm">
            {freshCount > 0
              ? `${plural(freshCount, "change")} since your last visit`
              : `${plural(total, "change")} on ${plural(days.length, "day")}`}
          </DialogDescription>
        </div>

        <div className="relative flex min-h-0 flex-1 flex-col sm:flex-row">
          <div
            ref={rail}
            // hidden under the large picture, so out of reach of the keyboard too
            inert={zoomed !== null}
            role="tablist"
            aria-label="Days"
            aria-orientation="vertical"
            onKeyDown={onRailKey}
            className="flex shrink-0 gap-1 overflow-x-auto border-b p-2 sm:w-52 sm:flex-col sm:gap-0 sm:overflow-x-visible sm:overflow-y-auto sm:border-r sm:border-b-0 sm:py-3"
          >
            {days.map((entry, position) => {
              const month = monthName(entry.day);
              const newMonth = month !== monthName(days[position - 1]?.day ?? "");
              return (
                <div key={entry.day} className="contents">
                  {newMonth && month && (
                    <p className="hidden px-3 pt-2 pb-1 text-xs font-medium text-muted-foreground first:pt-0 sm:block">
                      {month}
                    </p>
                  )}
                  <DayTab
                    entry={entry}
                    selected={position === index}
                    first={position === 0}
                    last={position === days.length - 1}
                    onPick={() => go(position)}
                  />
                </div>
              );
            })}
          </div>

          <div
            ref={panel}
            inert={zoomed !== null}
            role="tabpanel"
            aria-label={releaseDate(day.day)}
            className="min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6"
          >
            <div key={day.day} className="duration-200 animate-in fade-in-0">
              <h3 className="text-base font-semibold">{longDate(day.day)}</h3>
              <p className="text-sm text-muted-foreground">{plural(day.items.length, "change")}</p>
              <ol className="mt-3 divide-y">
                {day.items.map((item) => (
                  <li key={item.title} className="flex flex-col gap-3 py-4 sm:flex-row sm:items-start sm:gap-5">
                    <div className="min-w-0 flex-1">
                      <h4 className="font-medium">{item.title}</h4>
                      <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{item.text}</p>
                    </div>
                    {hasMedia(item) && (
                      <button
                        type="button"
                        onClick={(event) => zoom(item, event.currentTarget)}
                        aria-label={`Show ${item.title} larger`}
                        className="group relative aspect-16/10 w-full shrink-0 overflow-hidden rounded-md border bg-muted/40 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:w-48"
                      >
                        <Media item={item} dark={dark} />
                        <span className="absolute right-1.5 bottom-1.5 rounded bg-background/80 p-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
                          <Maximize2 className="size-3.5" />
                        </span>
                      </button>
                    )}
                  </li>
                ))}
              </ol>
            </div>
          </div>

          {zoomed && (
            <div className="absolute inset-0 z-10 flex flex-col bg-background p-4 duration-150 animate-in fade-in-0 sm:p-6">
              <div className="mb-3 flex items-center gap-3">
                <p className="min-w-0 flex-1 truncate font-medium">{zoomed.title}</p>
                <Button ref={back} variant="ghost" size="icon-sm" aria-label="Back to the list" onClick={unzoom}>
                  <X />
                </Button>
              </div>
              <div className="flex min-h-0 flex-1 items-center justify-center">
                <div className="aspect-16/10 max-h-full w-full overflow-hidden rounded-lg border bg-muted/40">
                  <Media item={zoomed} dark={dark} large />
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 border-t bg-muted/40 px-4 py-3 sm:px-6">
          <Button variant="ghost" size="sm" disabled={index === 0} onClick={() => go(index - 1)}>
            <ArrowUp /> Newer
          </Button>
          <Button variant="ghost" size="sm" disabled={index === days.length - 1} onClick={() => go(index + 1)}>
            <ArrowDown /> Older
          </Button>
          <Button className="ml-auto" onClick={onClose}>
            Got it
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** One day on the rail: a dot on the line on wide screens, a chip on narrow ones. */
function DayTab({
  entry,
  selected,
  first,
  last,
  onPick,
}: {
  entry: WhatsNewDay;
  selected: boolean;
  first: boolean;
  last: boolean;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      tabIndex={selected ? 0 : -1}
      onClick={onPick}
      className={cn(
        "group relative flex shrink-0 items-center gap-3 rounded-md border px-3 py-1.5 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:border-transparent sm:py-2",
        selected ? "bg-accent text-accent-foreground" : "hover:bg-muted/60",
      )}
    >
      {/* the line through the dots, broken off above the first and below the last */}
      <span aria-hidden className="relative hidden w-2.5 self-stretch sm:block">
        <span
          className={cn(
            "absolute left-1/2 w-px -translate-x-1/2 bg-border",
            first ? "top-1/2" : "-top-2",
            last ? "bottom-1/2" : "-bottom-2",
          )}
        />
        <span
          className={cn(
            "absolute top-1/2 left-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 bg-background",
            selected ? "border-brand bg-brand" : entry.fresh ? "border-brand" : "border-muted-foreground/50",
          )}
        />
      </span>
      <span className="min-w-0">
        <span className="flex items-center gap-2 text-sm font-medium whitespace-nowrap">
          {shortDate(entry.day)}
          {entry.fresh && (
            <span className="rounded-full bg-brand/15 px-1.5 text-[0.6875rem] leading-4 font-medium text-foreground">
              New
            </span>
          )}
        </span>
        <span className="hidden text-xs text-muted-foreground sm:block">{plural(entry.items.length, "change")}</span>
      </span>
    </button>
  );
}

function hasMedia(item: WhatsNewItem): boolean {
  return Boolean(item.video || item.image);
}

/**
 * The item's video, or else its screenshot or animation. A video plays muted in a loop, unless
 * reduced motion is asked for; then it waits for its controls, shown when `large`.
 */
function Media({ item, dark, large = false }: { item: WhatsNewItem; dark: boolean; large?: boolean }) {
  const video = (dark && item.videoDark) || item.video;
  const image = (dark && item.imageDark) || item.image;
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const fit = large ? "size-full object-contain" : "size-full object-cover object-top";
  if (video)
    return (
      <video
        src={video}
        poster={image}
        autoPlay={!still}
        controls={large && still}
        muted
        loop
        playsInline
        aria-label={item.title}
        className={fit}
      />
    );
  return image ? <img src={image} alt={large ? item.title : ""} loading="lazy" className={fit} /> : null;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function shortDate(day: string): string {
  return parseDay(day)?.toLocaleDateString(undefined, { month: "short", day: "numeric" }) ?? day;
}

function longDate(day: string): string {
  return parseDay(day)?.toLocaleDateString(undefined, { dateStyle: "full" }) ?? day;
}

function monthName(day: string): string | null {
  return parseDay(day)?.toLocaleDateString(undefined, { month: "long", year: "numeric" }) ?? null;
}

import { GitFork } from "lucide-react";
import { type CSSProperties, type ReactNode, useLayoutEffect, useRef, useState } from "react";
import type { CommitGraphLayout } from "../commitGraph.ts";

const LANE_WIDTH = 17;
const INSET = 14;
const TURN = 16;
const OVERSCAN = 80;
const COLORS = ["info", "ok", "bad", "merged", "warn", "series-5"];

const laneX = (lane: number): number => INSET + lane * LANE_WIDTH;

/** First position in an ordered run whose value is at or above the threshold. */
function lowerBound(length: number, value: (index: number) => number, threshold: number): number {
  let low = 0;
  let high = length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (value(middle) < threshold) low = middle + 1;
    else high = middle;
  }
  return low;
}

function paint(
  ctx: CanvasRenderingContext2D,
  graph: CommitGraphLayout,
  items: HTMLCollection,
  center: (index: number) => number,
  colors: string[],
  background: string,
  bounds: { left: number; right: number; top: number; bottom: number; end: number; openRow: number },
): void {
  const { left, right, top, bottom, end, openRow } = bounds;
  const firstLane = Math.max(0, Math.floor((left - INSET) / LANE_WIDTH));
  const lastLane = Math.min(graph.lanes.length - 1, Math.ceil((right - INSET) / LANE_WIDTH));
  const firstRow = lowerBound(graph.rows.length, center, top - TURN);
  const pastLastRow = lowerBound(graph.rows.length, center, bottom + 10);
  const color = (lane: number): string => colors[lane % colors.length] ?? background;

  ctx.lineWidth = 2;
  ctx.lineCap = "round";
  for (let lane = firstLane; lane <= lastLane; lane += 1) {
    const x = laneX(lane);
    ctx.beginPath();
    const spans = graph.lanes[lane] ?? [];
    const start = lowerBound(spans.length, (index) => spans[index]?.to ?? graph.rows.length, firstRow);
    for (let index = start; index < spans.length; index += 1) {
      const span = spans[index];
      if (!span || span.from >= pastLastRow) break;
      const from = center(span.from) + (span.straight ? 0 : TURN);
      // Extend past the clip at the end of a partial log, keeping the continuation flush with the border.
      const to = span.to < graph.rows.length ? center(span.to) : end + 2;
      if (from <= bottom && to >= top) {
        ctx.moveTo(x, Math.max(from, top - 2));
        ctx.lineTo(x, Math.min(to, bottom + 2));
      }
    }
    ctx.strokeStyle = color(lane);
    ctx.stroke();
  }

  for (let index = firstRow; index < pastLastRow; index += 1) {
    const row = graph.rows[index];
    const item = items.item(index);
    if (!row || !item) continue;
    const y = center(index);
    const merge = item.hasAttribute("data-merge");
    const open = index === openRow;
    const x = laneX(row.lane);
    for (const edge of row.edges) {
      const from = laneX(edge.from);
      const target = laneX(edge.to);
      if (Math.max(from, target) < left || Math.min(from, target) > right) continue;
      const middle = y + TURN / 2;
      const bendRadius = Math.min(TURN / 2, Math.abs(target - from) / 2);
      ctx.beginPath();
      ctx.moveTo(from, y);
      ctx.arcTo(from, middle, target, middle, bendRadius);
      ctx.arcTo(target, middle, target, y + TURN, bendRadius);
      ctx.lineTo(target, y + TURN);
      ctx.strokeStyle = color(Math.max(edge.from, edge.to));
      if (edge.boundary) ctx.setLineDash([2, 4]);
      ctx.stroke();
      if (edge.boundary) ctx.setLineDash([]);
    }
    if (x < left - 9 || x > right + 9) continue;
    const radius = merge ? 5 : 4.25;
    ctx.beginPath();
    ctx.arc(x, y, open ? 8.5 : radius + 1.5, 0, Math.PI * 2);
    ctx.fillStyle = background;
    ctx.fill();
    if (open) {
      ctx.globalAlpha = 0.3;
      ctx.fillStyle = color(row.lane);
      ctx.fill();
      ctx.globalAlpha = 1;
    }
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fillStyle = color(row.lane);
    ctx.fill();
    if (merge) {
      ctx.beginPath();
      ctx.arc(x, y, 2, 0, Math.PI * 2);
      ctx.fillStyle = background;
      ctx.fill();
    }
  }
}

/** The commit list and its graph gutter, painted only across the visible part of the list. */
export function CommitGraph({
  graph,
  openRow,
  children,
}: {
  graph: CommitGraphLayout | null;
  openRow: number;
  children: ReactNode;
}) {
  const list = useRef<HTMLUListElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const offset = useRef(0);
  const repaint = useRef<() => void>(() => {});
  const [width, setWidth] = useState(0);
  const [position, setPosition] = useState(0);
  const total = graph ? laneX(graph.lanes.length - 1) + INSET : 0;
  const steps = width && total ? Math.max(0, Math.ceil((total - width) / LANE_WIDTH)) : 0;

  useLayoutEffect(() => {
    const container = viewport.current;
    const element = list.current;
    const surface = canvas.current;
    const ctx = surface?.getContext("2d");
    if (!graph || !container || !element || !surface || !ctx) return;

    let rowHalf = 0;
    let colors: string[] = [];
    let background = "";
    let frame = 0;
    const draw = () => {
      frame = 0;
      const rect = container.getBoundingClientRect();
      const top = Math.max(0, Math.floor(-rect.top) - OVERSCAN);
      const bottom = Math.min(container.clientHeight, Math.ceil(window.innerHeight - rect.top) + OVERSCAN);
      const height = bottom - top;
      const gutter = container.clientWidth;
      surface.hidden = height <= 0 || gutter === 0;
      if (surface.hidden) return;

      const scale = Math.min(2, window.devicePixelRatio || 1);
      const pixelWidth = Math.ceil(gutter * scale);
      const pixelHeight = Math.ceil(height * scale);
      if (surface.width !== pixelWidth) surface.width = pixelWidth;
      if (surface.height !== pixelHeight) surface.height = pixelHeight;
      surface.style.height = `${height}px`;
      surface.style.transform = `translateY(${top}px)`;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, pixelWidth, pixelHeight);
      const left = Math.min(offset.current * LANE_WIDTH, Math.max(0, total - gutter));
      ctx.setTransform(
        pixelWidth / gutter,
        0,
        0,
        pixelHeight / height,
        (-left * pixelWidth) / gutter,
        (-top * pixelHeight) / height,
      );
      // Read only list-item boxes, so offscreen row contents can stay skipped by the browser.
      const centers = new Map<number, number>();
      const center = (index: number): number => {
        const cached = centers.get(index);
        if (cached !== undefined) return cached;
        const y = (element.children.item(index)?.getBoundingClientRect().top ?? rect.top) - rect.top + rowHalf;
        centers.set(index, y);
        return y;
      };
      paint(ctx, graph, element.children, center, colors, background, {
        left,
        right: left + gutter,
        top,
        bottom,
        end: container.clientHeight,
        openRow,
      });
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(draw);
    };
    const updateColors = () => {
      const style = getComputedStyle(container);
      colors = COLORS.map((name) => style.getPropertyValue(`--${name}`).trim());
      background = style.getPropertyValue("--background").trim();
      schedule();
    };
    const measure = () => {
      rowHalf = (element.firstElementChild?.firstElementChild?.getBoundingClientRect().height ?? 0) / 2;
      setWidth(container.clientWidth);
      schedule();
    };
    repaint.current = schedule;
    const resize = new ResizeObserver(measure);
    resize.observe(container);
    const theme = new MutationObserver(updateColors);
    theme.observe(document.documentElement, { attributeFilter: ["class", "data-theme", "data-palette"] });
    window.addEventListener("scroll", schedule, { capture: true, passive: true });
    window.addEventListener("resize", measure);
    updateColors();
    measure();
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      theme.disconnect();
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", measure);
      repaint.current = () => {};
    };
  }, [graph, openRow, total]);

  useLayoutEffect(() => {
    offset.current = Math.min(position, steps);
    repaint.current();
  }, [position, steps]);

  const style = { "--commit-graph-width": `min(${total}px, 28vw, 11rem)` } as CSSProperties;
  return (
    <>
      {graph && steps > 0 && (
        <label className="flex w-fit max-w-full items-center gap-2 rounded-md border bg-card px-2.5 py-1 text-xs text-muted-foreground">
          <GitFork aria-hidden="true" className="size-3.5 shrink-0 text-info" />
          <span className="whitespace-nowrap">Graph lanes</span>
          <input
            type="range"
            aria-label="Scroll graph lanes"
            aria-valuetext={`Lane offset ${Math.min(position, steps)} of ${steps}`}
            min={0}
            max={steps}
            value={Math.min(position, steps)}
            onChange={(event) => setPosition(event.currentTarget.valueAsNumber)}
            className="h-5 w-24 min-w-12 accent-info"
          />
          <span className="tabular-nums">{graph.lanes.length}</span>
        </label>
      )}
      <div className="relative rounded-lg border" style={style}>
        <ul ref={list} className="divide-y">
          {children}
        </ul>
        {graph && (
          <div
            ref={viewport}
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 left-0 w-(--commit-graph-width) overflow-hidden"
          >
            <canvas ref={canvas} className="absolute top-0 left-0 w-full" />
          </div>
        )}
      </div>
    </>
  );
}

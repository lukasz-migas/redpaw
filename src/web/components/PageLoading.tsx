import { LoaderCircle } from "lucide-react";
import { type ReactNode, useState } from "react";
import { cn } from "@/lib/utils";
import { ACTIVITY_KINDS } from "../../shared/activity.ts";
import { ago, REPORT_TIMEOUT_MS, useNow } from "../api.ts";
import type { Route } from "../route.ts";
import { Breadcrumbs } from "./Breadcrumbs.tsx";

const DETAIL_LABEL: Record<Route["page"], string> = {
  pull: "pull request",
  issue: "issue",
  run: "workflow run",
  repo: "repository",
};

function Skeleton({ className }: { className: string }) {
  return <div aria-hidden="true" className={cn("rounded-sm bg-muted-foreground/15", className)} />;
}

function LoadingStatus({ label }: { label: string }) {
  return (
    <p role="status" className="flex items-center gap-2 text-sm font-medium text-foreground">
      <LoaderCircle aria-hidden="true" className="size-4 shrink-0 text-muted-foreground motion-safe:animate-spin" />
      {label}
    </p>
  );
}

function LoadingPanel({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="overflow-hidden rounded-lg border bg-card">
      <div className="border-b bg-muted/40 px-3 py-2">
        <LoadingStatus label={label} />
      </div>
      {children}
    </div>
  );
}

function LoadingRows() {
  return (
    <div aria-hidden="true" className="divide-y">
      {["w-3/4", "w-3/5", "w-2/3"].map((width) => (
        <div key={width} className="flex items-center gap-3 px-3 py-2.5">
          <Skeleton className="size-4 shrink-0 rounded-full" />
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton className={cn("h-3.5 max-w-sm", width)} />
            <Skeleton className="h-2.5 w-2/5 max-w-48" />
          </div>
          <Skeleton className="hidden h-2.5 w-12 sm:block" />
        </div>
      ))}
    </div>
  );
}

/** Placeholder for a list whose rows are being fetched. */
export function ListLoading({ label }: { label: string }) {
  return (
    <LoadingPanel label={label}>
      <LoadingRows />
    </LoadingPanel>
  );
}

/** When a read of the release train counts as slow, and the page says so. */
const SLOW_MS = 10_000;

/** What reading the release train is doing, and once it is slow, what may be holding it up. */
export function releaseLoadingNote(waitedMs: number): string {
  const what = "Reading the tags, commits and workflows of every clone, as releases depend on each other.";
  if (waitedMs < SLOW_MS) return what;
  return `${what} This is slower than usual: git may be busy with other work or waiting on a slow drive. redpaw gives up after ${REPORT_TIMEOUT_MS / 60_000} minutes and shows an error.`;
}

/**
 * Placeholder for release data on the board and repository pages, with how long it has taken.
 * `lastError` is why the read before this one failed.
 */
export function ReleaseLoading({ lastError = null }: { lastError?: Error | null }) {
  const [since] = useState(() => Date.now());
  const now = useNow(1000);
  const waited = now - since;
  return (
    <div className="overflow-hidden rounded-lg border bg-card">
      <div className="space-y-1 border-b bg-muted/40 px-3 py-2">
        <div className="flex items-center justify-between gap-2">
          <LoadingStatus label="Loading the release train" />
          {waited >= SLOW_MS && (
            <span className="text-xs tabular-nums text-muted-foreground">
              {ago(new Date(since).toISOString(), now)}
            </span>
          )}
        </div>
        <p role="status" className="text-xs text-muted-foreground">
          {releaseLoadingNote(waited)}
        </p>
        {lastError && <p className="text-xs text-bad">The last try failed: {lastError.message}</p>}
      </div>
      <LoadingRows />
    </div>
  );
}

/** Keeps the breadcrumb and reserves space for the heading, metadata and first detail section. */
export function DetailLoading({ route }: { route: Route }) {
  const number = "number" in route ? ` #${route.number}` : "";
  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <Breadcrumbs route={route} />
        <Skeleton className="h-6 w-3/4 max-w-xl" />
        <div className="flex h-5 items-center gap-2">
          <Skeleton className="h-4 w-12 shrink-0 rounded-full" />
          <Skeleton className="h-2.5 w-3/5 max-w-sm" />
        </div>
      </div>
      <LoadingPanel label={`Loading ${DETAIL_LABEL[route.page]}${number}`}>
        <div className="space-y-2.5 px-3 py-4">
          <Skeleton className="h-3 w-5/6 max-w-2xl" />
          <Skeleton className="h-3 w-3/5 max-w-lg" />
          <Skeleton className="h-3 w-2/5 max-w-xs" />
        </div>
      </LoadingPanel>
    </div>
  );
}

/** Reserves space for the numbers and the plot of a repo's Insights tab. */
export function InsightsLoading() {
  return (
    <div className="space-y-3">
      <LoadingStatus label="Loading insights" />
      <div aria-hidden="true" className="space-y-3">
        <Skeleton className="h-20 w-full rounded-lg" />
        <Skeleton className="h-72 w-full rounded-lg" />
      </div>
    </div>
  );
}

/** Reserves space for the activity summary and timeline below the date controls. */
export function ActivityLoading() {
  return (
    <div className="space-y-3">
      <LoadingStatus label="Loading activity" />
      <div aria-hidden="true" className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
        {[...ACTIVITY_KINDS, "lines-changed"].map((kind) => (
          <div key={kind} className="space-y-2 rounded-lg border bg-card px-3 py-2">
            <Skeleton className="h-2.5 w-3/4 max-w-24" />
            <Skeleton className="h-5 w-8" />
          </div>
        ))}
      </div>
      <div className="overflow-hidden rounded-lg border bg-card">
        <LoadingRows />
      </div>
    </div>
  );
}

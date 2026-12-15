/**
 * The retry queue (ADR 0028): GitHub writes refused by a rate limit, waiting to be sent again once
 * it resets, and those that ended in the last day.
 */

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { RetryItem } from "../../shared/types.ts";
import { ago, retryQueued, retryTitle, useNow, useRetryAction } from "../api.ts";
import { pullHref } from "../route.ts";
import { timeOfDay } from "../toast.ts";
import { type Tone, ToneIcon } from "./status.tsx";

const STATE: Record<RetryItem["state"], { label: string; tone: Tone }> = {
  waiting: { label: "Waiting", tone: "off" },
  running: { label: "Sending", tone: "busy" },
  done: { label: "Done", tone: "ok" },
  "not-needed": { label: "Not needed", tone: "ok" },
  dropped: { label: "Dropped", tone: "bad" },
  expired: { label: "Gave up", tone: "bad" },
  cancelled: { label: "Cancelled", tone: "off" },
};

/** How long an ended item is listed; the server drops it only when the queue next changes. */
const ENDED_SHOWN_MS = 24 * 3_600_000;

/** When a queued write is tried next, or that it is being sent now. */
function nextTry(item: RetryItem): string {
  return item.state === "running" ? "sending it again now" : `retrying at ${timeOfDay(item.nextAt)}`;
}

/** A queued write of a pull request, on its page: when it is tried, and a way to cancel it. */
export function QueuedRetry({ item, disabled }: { item: RetryItem; disabled?: boolean }) {
  const act = useRetryAction();
  return (
    <span className="flex flex-wrap items-center gap-2 text-xs">
      <span className="text-warn">
        {retryTitle(item)} queued, {nextTry(item)}
      </span>
      <span className="text-muted-foreground">{item.note}</span>
      <Button
        variant="outline"
        size="xs"
        disabled={disabled || act.isPending || item.state !== "waiting"}
        onClick={() => act.mutate({ id: item.id, cancel: true })}
      >
        Cancel
      </Button>
    </span>
  );
}

/** One write in the queue, with Retry now and Cancel while it waits. */
function RetryRow({ item, now, onClose }: { item: RetryItem; now: number; onClose: () => void }) {
  const act = useRetryAction();
  const state = STATE[item.state];
  const waiting = item.state === "waiting";
  return (
    <li className="flex items-start gap-2 px-3 py-2 text-sm">
      <span className="mt-0.5 flex shrink-0">
        <ToneIcon tone={state.tone} label={state.label} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate">
          {retryTitle(item)} in{" "}
          <a href={pullHref(item.slug, item.number)} onClick={onClose} className="hover:underline">
            {item.slug}#{item.number}
          </a>
          {item.batchLabel && <span className="text-muted-foreground"> ({item.batchLabel})</span>}
        </span>
        <span className="block text-xs text-muted-foreground">
          {state.label}: {item.note}
        </span>
        <span className="block text-xs text-muted-foreground">
          {item.attempts} {item.attempts === 1 ? "try" : "tries"}
          {retryQueued(item) ? `, ${nextTry(item)}` : item.endedAt ? `, ended ${ago(item.endedAt, now)} ago` : ""}
          {item.device ? `, asked from ${item.device}` : ""}
        </span>
      </span>
      {waiting && (
        <span className="flex shrink-0 gap-1">
          <Button variant="outline" size="xs" disabled={act.isPending} onClick={() => act.mutate({ id: item.id })}>
            Retry now
          </Button>
          <Button
            variant="ghost"
            size="xs"
            disabled={act.isPending}
            onClick={() => act.mutate({ id: item.id, cancel: true })}
          >
            Cancel
          </Button>
        </span>
      )}
    </li>
  );
}

/** The retry queue: queued writes first, then those that ended in the last day, newest first. */
export function RetryQueueDialog({
  open,
  retries,
  onClose,
}: {
  open: boolean;
  retries: RetryItem[];
  onClose: () => void;
}) {
  const queued = retries.filter(retryQueued).sort((a, b) => a.nextAt.localeCompare(b.nextAt));
  const now = useNow(60_000);
  const ended = retries
    .filter((item) => !retryQueued(item) && item.endedAt && now - Date.parse(item.endedAt) < ENDED_SHOWN_MS)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const waiting = queued.filter((item) => item.state === "waiting");
  const act = useRetryAction();
  const [cancelling, setCancelling] = useState(false);
  /** Cancel every waiting one, one request each, so each is in the action history as the user's. */
  const cancelAll = async () => {
    setCancelling(true);
    for (const item of waiting) await act.mutateAsync({ id: item.id, cancel: true }).catch(() => undefined);
    setCancelling(false);
  };
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Retry queue</DialogTitle>
          <DialogDescription>
            Merges, branch updates and auto-merges that GitHub refused with a rate limit. Each is sent again once the
            limit resets, one at a time, after checking that the pull request still needs it. Every try is in the action
            history.
          </DialogDescription>
        </DialogHeader>
        {queued.length === 0 && ended.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing is queued.</p>
        ) : (
          <ul className="divide-y rounded-lg border">
            {[...queued, ...ended].map((item) => (
              <RetryRow key={item.id} item={item} now={now} onClose={onClose} />
            ))}
          </ul>
        )}
        {waiting.length > 1 && (
          <div className="flex justify-end">
            <Button variant="outline" size="sm" disabled={cancelling} onClick={() => void cancelAll()}>
              Cancel all {waiting.length}
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

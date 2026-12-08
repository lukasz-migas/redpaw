/**
 * The list behind the bell: what changed while the page was open, and the notification switch.
 * New alerts also show for a few seconds as toasts at the top right.
 */

import { GitPullRequest, Rocket, X } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { type Alert, type AlertMark, canNotify } from "../alerts.ts";
import { ToneIcon } from "./status.tsx";

const MARK_LABEL: Record<AlertMark, string> = {
  ok: "Passed",
  bad: "Failed",
  busy: "Running",
  off: "Finished",
  review: "Review requested",
  release: "Release run",
};

/** The icon of an alert: the state of its run, or a pull request for a review request. */
function AlertIcon({ mark }: { mark: AlertMark }) {
  if (mark === "review") {
    return <GitPullRequest aria-label={MARK_LABEL.review} className="size-4 shrink-0 text-info" />;
  }
  if (mark === "release") return <Rocket aria-label={MARK_LABEL.release} className="size-4 shrink-0 text-warn" />;
  return <ToneIcon tone={mark} label={MARK_LABEL[mark]} />;
}

/** Title and detail of an alert next to its icon. */
function AlertLine({ alert }: { alert: Alert }) {
  return (
    <>
      <span className="mt-0.5 flex shrink-0">
        <AlertIcon mark={alert.mark} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate">{alert.title}</span>
        <span className="block truncate text-xs text-muted-foreground">{alert.body}</span>
      </span>
    </>
  );
}

/** New alerts at the top right, below the header; each opens its page and closes on its own after a while. */
export function AlertToasts({ toasts, onDismiss }: { toasts: Alert[]; onDismiss: (id: string) => void }) {
  return (
    // above dialogs (z-50), like the other toasts
    <ol
      aria-label="Alerts"
      className="pointer-events-none fixed inset-x-4 top-14 z-60 flex flex-col gap-2 sm:left-auto sm:w-80"
    >
      {toasts.map((alert) => (
        <li
          key={alert.id}
          role="status"
          className="pointer-events-auto flex items-start gap-1 rounded-lg border bg-popover text-sm text-popover-foreground shadow-lg"
        >
          <a
            href={alert.href}
            onClick={() => onDismiss(alert.id)}
            className="flex min-w-0 flex-1 items-start gap-2 rounded-lg p-3 hover:bg-muted/50"
          >
            <AlertLine alert={alert} />
          </a>
          <button
            type="button"
            aria-label="Close"
            onClick={() => onDismiss(alert.id)}
            className="shrink-0 p-3 pl-1 text-muted-foreground hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        </li>
      ))}
    </ol>
  );
}

export function AlertsDialog({
  open,
  alerts,
  notify,
  onNotify,
  onClear,
  onClose,
}: {
  open: boolean;
  alerts: Alert[];
  /** Browser notifications are on. */
  notify: boolean;
  /** Turn them on or off; resolves to false when the browser refused. */
  onNotify: (on: boolean) => Promise<boolean>;
  onClear: () => void;
  onClose: () => void;
}) {
  const [refused, setRefused] = useState(false);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Alerts</DialogTitle>
          <DialogDescription>
            Pinned workflows that started or finished, reviews requested from you, and release run steps that need you,
            since this page was opened.
          </DialogDescription>
        </DialogHeader>
        {alerts.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing new.</p>
        ) : (
          <ul className="divide-y rounded-lg border">
            {alerts.map((alert) => (
              <li key={alert.id}>
                <a
                  href={alert.href}
                  onClick={onClose}
                  className="flex items-start gap-2 px-3 py-1.5 text-sm hover:bg-muted/50"
                >
                  <AlertLine alert={alert} />
                </a>
              </li>
            ))}
          </ul>
        )}
        <div className="flex items-center gap-2">
          {canNotify() ? (
            <label className="flex flex-1 items-center gap-1.5 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={notify}
                onChange={(event) => void onNotify(event.target.checked).then((ok) => setRefused(!ok))}
              />
              Also show browser notifications while this page is open
            </label>
          ) : (
            <p className="flex-1 text-xs text-muted-foreground">This browser cannot show notifications from a page.</p>
          )}
          <Button variant="outline" size="sm" disabled={alerts.length === 0} onClick={onClear}>
            Clear
          </Button>
        </div>
        {refused && (
          <p className="text-xs text-warn">
            The browser did not allow notifications. Allow them for this site in the browser settings and try again.
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}

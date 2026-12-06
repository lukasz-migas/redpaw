/** The list behind the bell: what changed while the page was open, and the notification switch. */

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { type Alert, canNotify } from "../alerts.ts";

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
            Pinned workflows that started or finished and reviews requested from you, since this page was opened.
          </DialogDescription>
        </DialogHeader>
        {alerts.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing new.</p>
        ) : (
          <ul className="divide-y rounded-lg border">
            {alerts.map((alert) => (
              <li key={alert.id}>
                <a href={alert.href} onClick={onClose} className="block px-3 py-1.5 text-sm hover:bg-muted/50">
                  {alert.title}
                  <span className="block truncate text-xs text-muted-foreground">{alert.body}</span>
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
          <p className="text-xs text-amber-600 dark:text-amber-400">
            The browser did not allow notifications. Allow them for this site in the browser settings and try again.
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}

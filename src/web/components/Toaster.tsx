/** The toasts of src/web/toast.ts, stacked at the bottom right, newest on top. */

import { CircleCheck, CircleX, Info, LoaderCircle, type LucideIcon, X } from "lucide-react";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";
import { dismissToast, type ToastKind, useToasts } from "../toast.ts";

const ICON: Record<ToastKind, LucideIcon> = {
  loading: LoaderCircle,
  success: CircleCheck,
  error: CircleX,
  info: Info,
};

const ICON_CLASS: Record<ToastKind, string> = {
  loading: "animate-spin text-muted-foreground",
  success: "text-ok",
  error: "text-bad",
  info: "text-muted-foreground",
};

export function Toaster() {
  const toasts = useToasts();
  return (
    // above dialogs (z-50), so a result shows even while one is open
    <ol
      aria-label="Notifications"
      className="pointer-events-none fixed inset-x-4 bottom-4 z-60 flex flex-col gap-2 sm:left-auto sm:w-80"
    >
      {toasts.map((toast) => {
        const Icon = ICON[toast.kind];
        return (
          <li
            key={toast.id}
            role={toast.kind === "error" ? "alert" : "status"}
            className="pointer-events-auto flex items-start gap-2 rounded-lg border bg-popover p-3 text-sm text-popover-foreground shadow-lg"
          >
            <Icon className={cn("mt-0.5 size-4 shrink-0", ICON_CLASS[toast.kind])} />
            <div className="min-w-0 flex-1 space-y-1.5">
              <p className="break-words whitespace-pre-line">{toast.message}</p>
              {toast.progress && (
                <div className="flex items-center gap-2">
                  <Progress
                    value={toast.progress.done}
                    max={toast.progress.total || 1}
                    aria-label={toast.message}
                    className="flex-1"
                  />
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {toast.progress.total === null ? "Starting" : `${toast.progress.done} of ${toast.progress.total}`}
                  </span>
                </div>
              )}
            </div>
            <button
              type="button"
              aria-label={toast.kind === "loading" ? "Hide until done" : "Close"}
              title={toast.kind === "loading" ? "Hide until done; the work goes on" : undefined}
              onClick={() => dismissToast(toast.id)}
              className="shrink-0 text-muted-foreground hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          </li>
        );
      })}
    </ol>
  );
}

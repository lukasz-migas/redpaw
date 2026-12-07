/** The toasts of src/web/toast.ts, stacked at the bottom right, newest on top. */

import { CircleCheck, CircleX, Info, LoaderCircle, type LucideIcon, X } from "lucide-react";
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
  success: "text-emerald-500",
  error: "text-red-500",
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
            <span className="min-w-0 flex-1 break-words whitespace-pre-line">{toast.message}</span>
            {toast.kind !== "loading" && (
              <button
                type="button"
                aria-label="Close"
                onClick={() => dismissToast(toast.id)}
                className="shrink-0 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            )}
          </li>
        );
      })}
    </ol>
  );
}

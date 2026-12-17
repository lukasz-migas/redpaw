/**
 * The toasts of src/web/toast.ts, stacked at the bottom right, newest on top. Each is tinted with
 * the colour of its kind; one that closes by itself has a line along its bottom edge that runs out
 * with its time, and stands still while the toast is out of view, under the pointer or focused.
 */

import { CircleCheck, CircleX, Info, LoaderCircle, type LucideIcon, TriangleAlert, X } from "lucide-react";
import { type CSSProperties, type FocusEvent, useLayoutEffect, useRef } from "react";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";
import {
  closesByItself,
  dismissToast,
  holdToast,
  releaseToast,
  TOAST_MS,
  type Toast,
  type ToastKind,
  useToasts,
} from "../toast.ts";

const ICON: Record<ToastKind, LucideIcon> = {
  loading: LoaderCircle,
  success: CircleCheck,
  warning: TriangleAlert,
  error: CircleX,
  info: Info,
};

/** The colour of each kind; a running toast stays plain. */
const TONE: Record<ToastKind, string | null> = {
  loading: null,
  success: "var(--ok)",
  warning: "var(--warn)",
  error: "var(--bad)",
  info: "var(--info)",
};

/** Show the stack of action notifications, including any that need to be scrolled into view. */
export function Toaster({
  onHistory,
}: {
  /** Open the action history on its failed actions, from a toast that offers it. */
  onHistory: () => void;
}) {
  const toasts = useToasts();
  return (
    // above dialogs (z-50), so a result shows even while one is open; kept inside the window and
    // scrolled when the toasts outgrow it, so every close button stays in reach; the margin is
    // padding inside the list, so the scroll edge does not clip the toasts' shadows
    <ol
      aria-label="Notifications"
      className="pointer-events-none fixed inset-x-0 bottom-[var(--board-nav-height,0px)] z-60 flex max-h-[calc(100dvh-var(--board-nav-height,0px))] flex-col gap-2 overflow-y-auto overscroll-contain p-4 sm:left-auto sm:w-88"
      // Radix locks scroll at the document while a dialog is open. Keep toast gestures inside this list.
      onWheel={(event) => event.stopPropagation()}
      onTouchMove={(event) => event.stopPropagation()}
    >
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} onHistory={onHistory} />
      ))}
    </ol>
  );
}

function ToastItem({ toast, onHistory }: { toast: Toast; onHistory: () => void }) {
  const { id } = toast;
  const itemRef = useRef<HTMLLIElement>(null);

  useLayoutEffect(() => {
    const item = itemRef.current;
    const stack = item?.parentElement;
    if (!item || !stack || typeof IntersectionObserver === "undefined") return;
    // A clipped loading toast can become a timed result in place. Observe it before the work ends.
    const minVisible = 0.5;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry) return;
        if (entry.intersectionRatio >= minVisible) releaseToast(id, "visibility");
        else holdToast(id, "visibility");
      },
      { root: stack, threshold: minVisible },
    );
    holdToast(id, "visibility");
    observer.observe(item);
    return () => {
      observer.disconnect();
      observer.takeRecords();
      releaseToast(id, "visibility");
    };
  }, [id]);

  const Icon = ICON[toast.kind];
  const tone = TONE[toast.kind];
  const release = (event: FocusEvent<HTMLLIElement>) => {
    // focus moving between the toast's own buttons keeps it held
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) releaseToast(toast.id, "focus");
  };
  return (
    <li
      ref={itemRef}
      role={toast.kind === "error" || toast.kind === "warning" ? "alert" : "status"}
      data-kind={toast.kind}
      style={tone ? ({ "--tone": tone } as CSSProperties) : undefined}
      onPointerEnter={() => holdToast(toast.id, "pointer")}
      onPointerLeave={() => releaseToast(toast.id, "pointer")}
      onFocus={() => holdToast(toast.id, "focus")}
      onBlur={release}
      className={cn(
        "pointer-events-auto relative flex shrink-0 items-start gap-2 overflow-hidden rounded-lg border p-3 text-sm text-popover-foreground shadow-lg",
        tone ? "toast-tone" : "bg-popover",
      )}
    >
      <Icon className={cn("mt-0.5 size-4 shrink-0", tone ? "text-(--tone)" : "animate-spin text-muted-foreground")} />
      <div className="min-w-0 flex-1 space-y-1.5">
        {/* a long message scrolls within the toast */}
        <p className="max-h-[40dvh] overflow-y-auto overscroll-contain break-words whitespace-pre-line">
          {toast.message}
        </p>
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
        {toast.history && (
          <button
            type="button"
            onClick={() => {
              dismissToast(toast.id);
              onHistory();
            }}
            className="text-xs font-medium underline underline-offset-2 hover:text-foreground"
          >
            View in history
          </button>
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
      {closesByItself(toast.kind) && (
        // started again when a running toast ends in one that closes by itself
        <span
          key={toast.kind}
          aria-hidden
          data-slot="toast-time"
          className="absolute inset-x-0 bottom-0 h-0.5 origin-left bg-(--tone)"
          style={{
            animation: `toast-time ${TOAST_MS}ms linear forwards`,
            animationPlayState: toast.paused ? "paused" : "running",
          }}
        />
      )}
    </li>
  );
}

/**
 * Ask before an action that cannot be taken back, as the merge, prune and tag push dialogs do. The
 * dialog names what will happen; Enter confirms (focus starts on the confirm button), Esc cancels.
 * The caller closes it on confirm and shows the action's progress in a toast.
 */

import { type ReactElement, type ReactNode, useRef } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

/**
 * How long after opening a press of the confirm button is ignored, so the second click of a
 * double click, or a held Enter, on the button that opened the dialog does not also confirm.
 */
export const CONFIRM_GRACE_MS = 400;

/** Whether a press at `now` of a dialog opened at `openedAt` counts as a confirmation. */
export function confirmArmed(openedAt: number, now: number): boolean {
  return now - openedAt >= CONFIRM_GRACE_MS;
}

export function ConfirmDialog({
  open,
  title,
  description,
  children,
  confirmLabel,
  destructive = false,
  disabled = false,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  /** The question, naming what it acts on, such as "Close pull request #12?". */
  title: ReactNode;
  /** What will happen, in a sentence or two. */
  description: ReactNode;
  children?: ReactNode;
  /** The confirm button's words, the action itself ("Close pull request"), never just "OK". */
  confirmLabel: ReactNode;
  destructive?: boolean;
  /** Keeps the confirm button off, as when the action no longer applies. */
  disabled?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}): ReactElement {
  const confirm = useRef<HTMLButtonElement>(null);
  const openedAt = useRef(0);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onCancel()}>
      <DialogContent
        className="sm:max-w-md"
        onOpenAutoFocus={(event) => {
          openedAt.current = Date.now();
          // a confirm button that is off cannot hold focus; the dialog's own choice stands then
          if (!confirm.current || confirm.current.disabled) return;
          event.preventDefault();
          confirm.current.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle className="break-words leading-snug">{title}</DialogTitle>
          <DialogDescription className="break-words">{description}</DialogDescription>
        </DialogHeader>
        {children}
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button
            ref={confirm}
            variant={destructive ? "destructive" : "default"}
            disabled={disabled}
            // a held Enter, from the key that opened the dialog, is not a confirmation
            onKeyDown={(event) => event.key === "Enter" && event.repeat && event.preventDefault()}
            onClick={() => {
              if (confirmArmed(openedAt.current, Date.now())) onConfirm();
            }}
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Plain form pieces styled to match the generated input component. */

import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

const CONTROL =
  "w-full rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50 dark:bg-input/30";

export const SELECT = cn(CONTROL, "h-8");
export const TEXTAREA = cn(CONTROL, "min-h-24 resize-y py-1.5");

/** A labelled form control. */
export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the control is passed in as children
    <label className="block space-y-1">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

/** An error from the server, or nothing. */
export function ErrorText({ error, className }: { error: unknown; className?: string }) {
  if (!error) return null;
  return (
    <p role="alert" className={cn("whitespace-pre-wrap break-words text-xs text-red-500", className)}>
      {error instanceof Error ? error.message : String(error)}
    </p>
  );
}

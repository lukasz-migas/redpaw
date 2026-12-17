/** Plain form pieces styled to match the generated input component. */

import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ago, post, RequestError } from "../api.ts";
import type { Restored } from "../drafts.ts";
import { errorMessage, openFailedHistory, showToast } from "../toast.ts";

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
export function ErrorText({
  error,
  className,
  history = false,
}: {
  error: unknown;
  className?: string;
  /**
   * The failed work is recorded in the action history, so offer to open it there: only when the
   * server answered with a failure (5xx). A refusal (4xx) never ran, and a request that never got
   * an answer may never have reached the server.
   */
  history?: boolean;
}) {
  if (!error) return null;
  return (
    <p role="alert" className={cn("whitespace-pre-wrap break-words text-xs text-bad", className)}>
      {error instanceof Error ? error.message : String(error)}
      {history && error instanceof RequestError && error.status >= 500 && (
        <>
          {" "}
          <Button
            type="button"
            variant="link"
            size="xs"
            className="h-auto px-0 align-baseline text-[length:inherit]"
            onClick={openFailedHistory}
          >
            View in history
          </Button>
        </>
      )}
    </p>
  );
}

/** Open the terminal chosen in settings in the worktree that needs attention. */
export function OpenWorktreeTerminal({ path }: { path: string }) {
  return (
    <Button
      type="button"
      variant="link"
      size="xs"
      className="h-auto px-0"
      onClick={() => {
        post("/api/open", { path, target: "terminal" }).catch((error: unknown) =>
          showToast("error", errorMessage(error)),
        );
      }}
    >
      Open in terminal
    </Button>
  );
}

/** Says that a draft from an earlier visit was put back, with a way to throw it away; or nothing. */
export function RestoredDraft({ restored, onDiscard }: { restored: Restored | null; onDiscard: () => void }) {
  if (!restored) return null;
  const when =
    restored.savedAt === null ? "" : ` from ${ago(new Date(restored.savedAt).toISOString(), Date.now())} ago`;
  return (
    <p className="flex items-center gap-1 text-xs text-muted-foreground">
      Restored a draft{when}.
      <Button type="button" variant="link" size="xs" className="h-auto px-0" onClick={onDiscard}>
        Discard
      </Button>
    </p>
  );
}

/** A set of names shown as toggle buttons. */
export function Toggles({
  label,
  options,
  chosen,
  onToggle,
}: {
  label: string;
  options: { name: string; mark?: ReactNode }[];
  chosen: Set<string>;
  onToggle: (name: string) => void;
}) {
  if (options.length === 0) return null;
  return (
    <fieldset className="space-y-1">
      <legend className="text-xs font-medium text-muted-foreground">{label}</legend>
      <div className="flex max-h-24 flex-wrap gap-1 overflow-y-auto">
        {options.map((option) => (
          <button
            key={option.name}
            type="button"
            aria-pressed={chosen.has(option.name)}
            onClick={() => onToggle(option.name)}
            className={cn(
              "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring",
              chosen.has(option.name)
                ? "border-primary bg-primary text-primary-foreground"
                : "text-muted-foreground hover:bg-muted",
            )}
          >
            {option.mark}
            {option.name}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

/** The set with `name` added, or removed when it was in it. */
export function toggled(set: Set<string>, name: string): Set<string> {
  const next = new Set(set);
  if (!next.delete(name)) next.add(name);
  return next;
}

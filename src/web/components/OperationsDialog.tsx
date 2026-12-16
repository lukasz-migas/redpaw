/**
 * Operations (issue #186): bulk runs as they go, what the actions of the last day came to, and the
 * GitHub writes waiting in the retry queue (ADR 0028), in one place. Everything comes from the
 * server, so a reload or another device shows the same. A step opens to its history entry.
 */

import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";
import { actionCategory } from "../../shared/actions.ts";
import type { RetryItem } from "../../shared/types.ts";
import { useOperations, useRetryAction } from "../api.ts";
import { type Operation, operationsOf, type Step, stepCounts } from "../operations.ts";
import {
  CATEGORY_ICON,
  Chevron,
  type DotTone,
  EntryDetail,
  EntryLine,
  LINE_GRID,
  StatusDot,
  TIME,
  timeOf,
} from "./ActionHistoryDialog.tsx";
import { nextTry, RETRY_STATE, RetryList } from "./RetryQueue.tsx";

const STEP_TONE: Record<Step["state"], DotTone> = {
  ok: "ok",
  failed: "failed",
  queued: "waiting",
  sending: "running",
};

/** How an operation stands as a whole: running, any step failed or unknown, any waiting, or done. */
function operationTone(operation: Operation): DotTone {
  if (operation.state === "running") return "running";
  if (operation.failed > 0 || operation.unknown > 0) return "failed";
  if (operation.queued > 0) return "waiting";
  return "ok";
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-1">
      <h3 className="px-2 text-xs font-medium">{title}</h3>
      {children}
    </section>
  );
}

/**
 * Under a step the retry queue took: when it is tried again, with Retry now and Cancel while it
 * waits, or how the retry ended.
 */
function StepRetry({ item, tries, indent }: { item: RetryItem; tries: number; indent: boolean }) {
  const act = useRetryAction();
  const waiting = item.state === "waiting";
  const queued = waiting || item.state === "running";
  return (
    <div
      className={cn("flex flex-wrap items-center gap-2 pb-1 text-xs text-muted-foreground", indent ? "ml-16" : "ml-11")}
    >
      <span className={queued ? "text-warn" : undefined}>
        {queued ? `Queued to retry, ${nextTry(item)}` : `${RETRY_STATE[item.state].label}: ${item.note}`}
      </span>
      {tries > 1 && <span>{tries} tries recorded</span>}
      {waiting && (
        <>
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
        </>
      )}
    </div>
  );
}

/** One step as a history line, opening to its entry; with its retry under it when it has one. */
function StepLine({
  step,
  indent,
  open,
  onToggle,
  onFollow,
}: {
  step: Step;
  indent: boolean;
  open: boolean;
  onToggle: () => void;
  onFollow: () => void;
}) {
  return (
    <div>
      <EntryLine
        entry={step.entry}
        tone={STEP_TONE[step.state]}
        selected={false}
        open={open}
        indent={indent}
        onToggle={onToggle}
        onFollow={onFollow}
      />
      {step.retry && <StepRetry item={step.retry} tries={step.tries} indent={indent} />}
      {open && <EntryDetail id={step.entry.id} indent={indent} />}
    </div>
  );
}

/** A bulk run as one line that opens to its steps, with its progress while it runs. */
function OperationBlock({
  operation,
  isOpen,
  isStepOpen,
  onToggle,
  onToggleStep,
  onFollow,
}: {
  operation: Operation;
  isOpen: boolean;
  isStepOpen: (key: string) => boolean;
  onToggle: () => void;
  onToggleStep: (key: string) => void;
  onFollow: () => void;
}) {
  const single = operation.label === null ? operation.steps[0] : undefined;
  if (single) {
    return (
      <StepLine
        step={single}
        indent={false}
        open={isStepOpen(single.key)}
        onToggle={() => onToggleStep(single.key)}
        onFollow={onFollow}
      />
    );
  }
  const newest = operation.steps[0];
  const Icon = newest ? CATEGORY_ICON[actionCategory(newest.entry.type)] : null;
  const recorded = operation.steps.length;
  return (
    <div>
      <div className="flex items-center rounded-md">
        <button
          type="button"
          aria-expanded={isOpen}
          onClick={onToggle}
          className={LINE_GRID}
          title={new Date(operation.at).toLocaleString()}
        >
          <Chevron open={isOpen} always />
          <StatusDot tone={operationTone(operation)} />
          <span className={TIME}>{timeOf(operation.at)}</span>
          {Icon ? <Icon className="size-3.5 text-muted-foreground" aria-hidden /> : <span />}
          <span className="flex min-w-0 items-baseline gap-2 whitespace-nowrap">
            <span className="truncate">{operation.label}</span>
            <span
              className={cn(
                "truncate text-xs tabular-nums",
                operation.failed > 0 || operation.unknown > 0 ? "text-bad" : "text-muted-foreground",
              )}
            >
              {stepCounts(operation) || "Starting"}
            </span>
          </span>
        </button>
      </div>
      {operation.state === "running" && operation.total !== null && (
        <div className="ml-11 flex items-center gap-2 pr-2 pb-1">
          <Progress
            value={recorded}
            max={operation.total || 1}
            aria-label={`${operation.label}: ${recorded} of ${operation.total}`}
            className="flex-1"
          />
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {recorded} of {operation.total}
          </span>
        </div>
      )}
      {operation.unknown > 0 && (
        <p className="ml-11 pr-2 pb-1 text-xs text-bad">
          redpaw stopped during this run. {operation.unknown} of {operation.total} steps never reported, so how they
          ended is not known; look at those repositories before running it again.
        </p>
      )}
      {isOpen &&
        operation.steps.map((step) => (
          <StepLine
            key={step.key}
            step={step}
            indent
            open={isStepOpen(step.key)}
            onToggle={() => onToggleStep(step.key)}
            onFollow={onFollow}
          />
        ))}
    </div>
  );
}

/** The operations panel: the retry queue, bulk runs going on, then what the last day came to. */
export function OperationsDialog({
  open,
  retries,
  onHistory,
  onClose,
}: {
  open: boolean;
  retries: RetryItem[];
  /** Open the full action history, for older entries and searching. */
  onHistory: () => void;
  onClose: () => void;
}) {
  const page = useOperations(open);
  const [openOperations, setOpenOperations] = useState<ReadonlySet<string>>(new Set());
  const [openSteps, setOpenSteps] = useState<ReadonlySet<string>>(new Set());
  const toggle = (set: (update: (before: ReadonlySet<string>) => ReadonlySet<string>) => void, key: string) =>
    set((before) => {
      const next = new Set(before);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const all = page.data ? operationsOf(page.data, retries) : [];
  const running = all.filter((operation) => operation.state === "running");
  const recent = all.filter((operation) => operation.state !== "running");

  const block = (operation: Operation) => (
    <OperationBlock
      key={operation.key}
      operation={operation}
      // a running one is open, so its steps show as they come
      isOpen={openOperations.has(operation.key) !== (operation.state === "running")}
      // a step's key is unique only inside its operation
      isStepOpen={(key) => openSteps.has(`${operation.key}:${key}`)}
      onToggle={() => toggle(setOpenOperations, operation.key)}
      onToggleStep={(key) => toggle(setOpenSteps, `${operation.key}:${key}`)}
      onFollow={onClose}
    />
  );

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="flex max-h-[85dvh] flex-col gap-3 sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Operations</DialogTitle>
          <DialogDescription>
            Bulk runs as they go, what the actions of the last day came to, and GitHub writes waiting to be sent again
            after a rate limit. Open a step for the commands it ran.
          </DialogDescription>
        </DialogHeader>
        <div className="-mx-2 min-h-0 flex-1 space-y-4 overflow-y-auto px-2 text-sm">
          {retries.length > 0 && (
            <Section title="Retry queue">
              <RetryList retries={retries} onClose={onClose} />
            </Section>
          )}
          {page.isPending ? (
            <p className="py-6 text-center text-muted-foreground">Loading</p>
          ) : page.error ? (
            <p className="py-6 text-center text-bad">{page.error.message}</p>
          ) : (
            <>
              {running.length > 0 && <Section title="Running">{running.map(block)}</Section>}
              <Section title="Last 24 hours">
                {recent.length === 0 ? (
                  <p className="px-2 py-2 text-muted-foreground">Nothing was run in the last day.</p>
                ) : (
                  recent.map(block)
                )}
                {page.data?.more && (
                  <p className="px-2 py-1 text-xs text-muted-foreground">
                    Only the newest entries of the day are shown; open the action history for the rest.
                  </p>
                )}
              </Section>
            </>
          )}
        </div>
        <div className="flex justify-end">
          <Button variant="outline" size="sm" onClick={onHistory}>
            Open action history
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

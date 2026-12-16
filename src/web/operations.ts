/**
 * The rows of the operations panel (issue #186): recent actions grouped by the bulk run they
 * belong to, each step with how it ended or that it waits in the retry queue (ADR 0028).
 */

import type { ActionEntry, OperationsPage } from "../shared/actions.ts";
import type { RetryItem } from "../shared/types.ts";

/** How a step stands: done, failed, waiting in the retry queue, or being sent again now. */
export type StepState = "ok" | "failed" | "queued" | "sending";

/** One step of an operation: an action, with the retries of it when the retry queue took it. */
export interface Step {
  key: string;
  /** Its newest entry: the last try. */
  entry: ActionEntry;
  /** Entries recorded for it: the first try and each retry. */
  tries: number;
  state: StepState;
  /** The retry queue item it went into, if it is still listed there. */
  retry: RetryItem | null;
}

/** A bulk run, or one action on its own, with its steps. */
export interface Operation {
  key: string;
  /** The bulk run's label, such as "Pull all"; null for one action on its own. */
  label: string | null;
  state: "running" | "ended" | "interrupted";
  /** How many steps it was started with; null when that was not recorded. */
  total: number | null;
  /** Newest first. */
  steps: Step[];
  /** Its latest activity, in milliseconds since the epoch. */
  at: number;
  ok: number;
  failed: number;
  /** Steps waiting in the retry queue or being sent again. */
  queued: number;
  /** Steps a running bulk run has not recorded yet. */
  pending: number;
  /** Steps a bulk run that redpaw stopped during never recorded, so how they ended is not known. */
  unknown: number;
}

/** How a step stands, from its last try and the retry queue item it went into. */
function stateOf(entry: ActionEntry, retry: RetryItem | null): StepState {
  if (retry?.state === "waiting") return "queued";
  if (retry?.state === "running") return "sending";
  return entry.status;
}

/**
 * The operations of `page`, newest first. Entries of one bulk run are one operation, and the
 * tries of one queued write (sharing its retry id) are one step. A bulk run that has recorded
 * nothing yet is listed too.
 */
export function operationsOf(page: OperationsPage, retries: RetryItem[]): Operation[] {
  const retryById = new Map(retries.map((item) => [item.id, item]));
  const batchById = new Map(page.batches.map((batch) => [batch.id, batch]));
  const groups = new Map<string, { batchId: string | null; label: string | null; entries: ActionEntry[] }>();
  for (const batch of page.batches) {
    groups.set(`batch:${batch.id}`, { batchId: batch.id, label: batch.label, entries: [] });
  }
  for (const entry of page.entries) {
    const key = entry.batchId
      ? `batch:${entry.batchId}`
      : entry.retryId
        ? `retry:${entry.retryId}`
        : `entry:${entry.id}`;
    const group = groups.get(key);
    if (group) group.entries.push(entry);
    else groups.set(key, { batchId: entry.batchId, label: entry.batchLabel, entries: [entry] });
  }
  const result: Operation[] = [];
  for (const [key, group] of groups) {
    const batch = group.batchId ? batchById.get(group.batchId) : undefined;
    const steps = new Map<string, Step>();
    // newest first, so the first entry of a step is its last try
    for (const entry of [...group.entries].sort((a, b) => b.id - a.id)) {
      const stepKey = entry.retryId ? `retry:${entry.retryId}` : `entry:${entry.id}`;
      const known = steps.get(stepKey);
      if (known) {
        known.tries += 1;
        continue;
      }
      const retry = (entry.retryId && retryById.get(entry.retryId)) || null;
      steps.set(stepKey, { key: stepKey, entry, tries: 1, state: stateOf(entry, retry), retry });
    }
    const list = [...steps.values()];
    const count = (state: StepState) => list.filter((step) => step.state === state).length;
    const state = !batch ? "ended" : batch.endedAt === null ? "running" : batch.interrupted ? "interrupted" : "ended";
    const left = batch ? Math.max(0, batch.total - list.length) : 0;
    result.push({
      key,
      label: group.batchId ? (group.label ?? batch?.label ?? "Batch") : null,
      state,
      total: batch?.total ?? null,
      steps: list,
      at: Math.max(batch?.startedAt ?? 0, ...list.map((step) => step.entry.at)),
      ok: count("ok"),
      failed: count("failed"),
      queued: count("queued") + count("sending"),
      pending: state === "running" ? left : 0,
      unknown: state === "interrupted" ? left : 0,
    });
  }
  return result.sort((a, b) => b.at - a.at);
}

/** "3 done, 1 failed, 2 queued to retry, 1 unknown": what an operation's steps came to. */
export function stepCounts(operation: Operation): string {
  const parts = [
    operation.ok > 0 ? `${operation.ok} done` : "",
    operation.failed > 0 ? `${operation.failed} failed` : "",
    operation.queued > 0 ? `${operation.queued} queued to retry` : "",
    operation.pending > 0 ? `${operation.pending} to go` : "",
    operation.unknown > 0 ? `${operation.unknown} unknown` : "",
  ];
  return parts.filter(Boolean).join(", ");
}

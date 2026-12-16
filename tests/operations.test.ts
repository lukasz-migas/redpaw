import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActionBatch, ActionEntry, OperationsPage } from "../src/shared/actions.ts";
import type { RetryItem } from "../src/shared/types.ts";
import { atMostEvery } from "../src/web/api.ts";
import { operationsOf, stepCounts } from "../src/web/operations.ts";

const entry = (id: number, fields: Partial<ActionEntry> = {}): ActionEntry => ({
  id,
  at: 1_000 + id,
  type: "git.pull",
  summary: `step ${id}`,
  repo: "o/r",
  branch: "main",
  path: "/r",
  target: null,
  link: null,
  status: "ok",
  durationMs: 5,
  device: null,
  batchId: null,
  batchLabel: null,
  retryId: null,
  ...fields,
});

const batch = (fields: Partial<ActionBatch> = {}): ActionBatch => ({
  id: "b1",
  label: "Pull all",
  total: 3,
  startedAt: 1_000,
  endedAt: null,
  interrupted: false,
  ...fields,
});

const retry = (fields: Partial<RetryItem> = {}): RetryItem => ({
  id: "r1",
  slug: "o/r",
  number: 7,
  action: "merge",
  source: "deps",
  headSha: "a".repeat(40),
  method: null,
  deleteBranch: false,
  baseRef: null,
  device: null,
  batchId: "b1",
  batchLabel: "Merge dependency updates",
  state: "waiting",
  note: "GitHub rate limit",
  attempts: 1,
  nextAt: "2026-12-16T17:30:00.000Z",
  createdAt: "2026-12-16T17:00:00.000Z",
  endedAt: null,
  ...fields,
});

const page = (batches: ActionBatch[], entries: ActionEntry[]): OperationsPage => ({
  batches,
  // the server lists entries newest first
  entries: [...entries].sort((a, b) => b.id - a.id),
  more: false,
});

describe("operationsOf", () => {
  it("groups the entries of a running bulk run, counting the steps still to come", () => {
    const [operation, ...rest] = operationsOf(
      page(
        [batch()],
        [
          entry(1, { batchId: "b1", batchLabel: "Pull all" }),
          entry(2, { batchId: "b1", batchLabel: "Pull all", status: "failed" }),
        ],
      ),
      [],
    );
    expect(rest).toEqual([]);
    expect(operation).toMatchObject({ label: "Pull all", state: "running", total: 3, ok: 1, failed: 1, pending: 1 });
    expect(operation?.steps.map((step) => step.entry.id)).toEqual([2, 1]);
    expect(operation && stepCounts(operation)).toBe("1 done, 1 failed, 1 to go");
  });

  it("lists a bulk run that has recorded nothing yet", () => {
    const [operation] = operationsOf(page([batch({ total: 2 })], []), []);
    expect(operation).toMatchObject({ state: "running", steps: [], pending: 2, at: 1_000 });
    expect(operation && stepCounts(operation)).toBe("2 to go");
  });

  it("says how many steps of an interrupted run have no known outcome", () => {
    const [operation] = operationsOf(
      page([batch({ endedAt: 2_000, interrupted: true, total: 4 })], [entry(1, { batchId: "b1" })]),
      [],
    );
    expect(operation).toMatchObject({ state: "interrupted", unknown: 3, pending: 0 });
  });

  it("does not claim unknown steps for a run that ended normally with fewer entries", () => {
    // a step refused before it ran is never recorded
    const [operation] = operationsOf(page([batch({ endedAt: 2_000 })], [entry(1, { batchId: "b1" })]), []);
    expect(operation).toMatchObject({ state: "ended", unknown: 0, pending: 0 });
  });

  it("makes the tries of one queued write one step, waiting while its retry is queued", () => {
    const operations = operationsOf(
      page(
        [batch({ label: "Merge dependency updates", total: 2, endedAt: 2_000 })],
        [
          entry(1, { type: "pull.merge", batchId: "b1", status: "ok" }),
          entry(2, { type: "pull.merge", batchId: "b1", status: "failed", retryId: "r1" }),
          entry(5, { type: "pull.merge", batchId: "b1", status: "failed", retryId: "r1" }),
        ],
      ),
      [retry()],
    );
    const steps = operations[0]?.steps ?? [];
    expect(steps.map((step) => [step.entry.id, step.state, step.tries])).toEqual([
      [5, "queued", 2],
      [1, "ok", 1],
    ]);
    expect(steps[0]?.retry?.id).toBe("r1");
    expect(operations[0]).toMatchObject({ ok: 1, failed: 0, queued: 1, at: 1_005 });
  });

  it("takes how a retry ended from its last try", () => {
    const [operation] = operationsOf(
      page(
        [],
        [
          entry(1, { type: "pull.merge", status: "failed", retryId: "r1" }),
          entry(2, { type: "pull.merge", status: "ok", retryId: "r1" }),
        ],
      ),
      [retry({ state: "done", batchId: null, endedAt: "2026-12-16T17:31:00.000Z" })],
    );
    // one action on its own, retried: one operation of one step
    expect(operation).toMatchObject({ label: null, total: null, state: "ended", ok: 1, failed: 0 });
    expect(operation?.steps).toHaveLength(1);
  });

  it("keeps a run recorded without its number of steps, and single actions, apart, newest first", () => {
    const operations = operationsOf(
      page(
        [],
        [
          entry(1, { batchId: "old", batchLabel: "Release run" }),
          entry(2),
          entry(3, { batchId: "old", batchLabel: "Release run" }),
        ],
      ),
      [],
    );
    expect(operations.map((operation) => [operation.label, operation.total, operation.steps.length])).toEqual([
      ["Release run", null, 2],
      [null, null, 1],
    ]);
  });
});

describe("atMostEvery", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps running while calls keep coming, folding the calls of each wait into one", () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const reread = atMostEvery(500, run);
    // a step every 200 ms, as a busy "Pull all" records them, for 2 seconds
    for (let at = 0; at < 2_000; at += 200) {
      reread.call();
      vi.advanceTimersByTime(200);
    }
    expect(run.mock.calls.length).toBeGreaterThanOrEqual(3);
    run.mockClear();
    vi.advanceTimersByTime(1_000);
    // the calls of the last wait still run once, then nothing more
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("runs nothing once cancelled", () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const reread = atMostEvery(500, run);
    reread.call();
    reread.cancel();
    vi.advanceTimersByTime(1_000);
    expect(run).not.toHaveBeenCalled();
  });
});

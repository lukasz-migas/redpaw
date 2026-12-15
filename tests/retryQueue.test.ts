import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.ts";
import type { Board } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { Cache } from "../src/server/config.ts";
import { RateLimitError } from "../src/server/github.ts";
import { type ActionFields, ActionHistory, Refusal } from "../src/server/history.ts";
import { Remote } from "../src/server/remote.ts";
import {
  ENDED_KEEP_MS,
  judge,
  MAX_RETRY_ATTEMPTS,
  Queued,
  RETRY_EXPIRE_MS,
  RETRY_MARGIN_MS,
  RETRY_SPACING_MS,
  type RetryGitHub,
  RetryQueue,
  type RetryRead,
  type RetrySpec,
  type RetryTimers,
} from "../src/server/retryQueue.ts";
import type { RateLimitPause, RetryItem } from "../src/shared/types.ts";

// the token normally comes from `gh auth token`
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (_file: string, _args: string[], _options: unknown, done: (e: null, out: string, err: string) => void) =>
    done(null, "test-token\n", ""),
}));

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const START = Date.parse("2026-12-15T17:20:00Z");

function read(change: Partial<RetryRead> = {}): RetryRead {
  return {
    state: "OPEN",
    headSha: HEAD,
    isDraft: false,
    mergeState: "CLEAN",
    autoMerge: false,
    behind: null,
    keptGreen: false,
    ...change,
  };
}

function spec(change: Partial<RetrySpec> = {}): RetrySpec {
  return {
    slug: "Org/App",
    number: 160,
    action: "merge",
    source: "pull",
    headSha: HEAD,
    method: "merge",
    deleteBranch: false,
    baseRef: null,
    device: null,
    batchId: null,
    batchLabel: null,
    ...change,
  };
}

describe("judge", () => {
  const merge = { action: "merge" as const, headSha: HEAD };

  it("sends a write that still makes sense", () => {
    expect(judge(merge, read())).toEqual({ kind: "send" });
    expect(judge({ action: "update-branch", headSha: HEAD }, read({ behind: 3 }))).toEqual({ kind: "send" });
    // a behind count GitHub could not give is left to GitHub
    expect(judge({ action: "update-branch", headSha: HEAD }, read({ behind: null }))).toEqual({ kind: "send" });
    expect(judge({ action: "auto-merge", headSha: HEAD }, read({ mergeState: "BLOCKED" }))).toEqual({ kind: "send" });
  });

  it("never merges an already merged pull request", () => {
    for (const action of ["merge", "update-branch", "auto-merge"] as const) {
      expect(judge({ action, headSha: HEAD }, read({ state: "MERGED" }))).toMatchObject({ kind: "not-needed" });
    }
  });

  it("finds a write done elsewhere no longer needed", () => {
    expect(judge({ action: "update-branch", headSha: HEAD }, read({ behind: 0 }))).toMatchObject({
      kind: "not-needed",
      note: /up to date/,
    });
    expect(judge({ action: "auto-merge", headSha: HEAD }, read({ autoMerge: true }))).toMatchObject({
      kind: "not-needed",
    });
    expect(judge({ action: "auto-merge", headSha: HEAD }, read({ keptGreen: true }))).toMatchObject({
      kind: "not-needed",
    });
  });

  it("drops one that is gone, closed, moved, a draft or in conflict", () => {
    expect(judge(merge, null)).toMatchObject({ kind: "dropped" });
    expect(judge(merge, read({ state: "CLOSED" }))).toMatchObject({ kind: "dropped", note: /closed/ });
    expect(judge(merge, read({ headSha: OTHER }))).toMatchObject({ kind: "dropped", note: /New commits/ });
    expect(judge(merge, read({ isDraft: true }))).toMatchObject({ kind: "dropped", note: /draft/ });
    expect(judge(merge, read({ mergeState: "DIRTY" }))).toMatchObject({ kind: "dropped", note: /conflicts/ });
    expect(judge({ action: "update-branch", headSha: HEAD }, read({ headSha: OTHER }))).toMatchObject({
      kind: "dropped",
    });
  });
});

/** A clock the test moves by hand, and the timer the queue set last. */
function fakeTimers() {
  const clock = { now: START, timer: null as { run: () => void; at: number } | null };
  const timers: RetryTimers = {
    now: () => clock.now,
    set: (run, ms) => {
      clock.timer = { run, at: clock.now + ms };
      return clock.timer;
    },
    clear: (handle) => {
      if (clock.timer === handle) clock.timer = null;
    },
  };
  return { clock, timers };
}

/** GitHub as the queue sees it: `reads` answer in turn (the last one repeats), sends are kept. */
function fakeGitHub(...reads: (RetryRead | null)[]) {
  const sent: RetryItem[] = [];
  const failures: Error[] = [];
  const github: RetryGitHub = {
    read: async () => (reads.length > 1 ? reads.shift() : reads[0]) ?? null,
    send: async (item) => {
      const failure = failures.shift();
      if (failure) throw failure;
      sent.push(item);
      return `Merged #${item.number} (${item.method})`;
    },
  };
  return { github, sent, failNext: (...errors: Error[]) => failures.push(...errors) };
}

function setup(...reads: (RetryRead | null)[]) {
  const history = new ActionHistory(":memory:");
  const published: RetryItem[][] = [];
  const board = { setRetries: (items: RetryItem[]) => published.push(items) };
  const { clock, timers } = fakeTimers();
  const gh = fakeGitHub(...(reads.length > 0 ? reads : [read()]));
  const queue = new RetryQueue(history, board, gh.github, timers);
  return { history, published, clock, timers, queue, board, ...gh };
}

const limit = (until: number) => new RateLimitError(until, "all");

/** Queue a write the way a route does: its work refused for a rate limit until `until`. */
async function queueWrite(queue: RetryQueue, until: number, change: Partial<RetrySpec> = {}): Promise<RetryItem> {
  const fields: ActionFields = { type: "pull.merge", summary: "Merge #160 (merge)" };
  const error = await queue
    .guard(spec(change), fields, async () => {
      throw limit(until);
    })
    .catch((thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(Queued);
  expect(fields.retry).toBe((error as Queued).item.id);
  return (error as Queued).item;
}

describe("RetryQueue", () => {
  it("queues a rate-limited write for after the reset, and lets other errors and results through", async () => {
    const { queue, clock } = setup();
    const reset = START + 60_000;
    const item = await queueWrite(queue, reset);
    expect(item).toMatchObject({ state: "waiting", attempts: 1, note: "GitHub secondary rate limit reached" });
    expect(Date.parse(item.nextAt)).toBe(reset + RETRY_MARGIN_MS);
    expect(clock.timer?.at).toBe(reset + RETRY_MARGIN_MS);

    const fields: ActionFields = { type: "pull.merge", summary: "" };
    await expect(queue.guard(spec(), fields, async () => "done")).resolves.toBe("done");
    await expect(
      queue.guard(spec(), fields, async () => {
        throw new Error("Base branch was modified");
      }),
    ).rejects.toThrow("Base branch was modified");
    expect(queue.list()).toHaveLength(1);
  });

  it("says in the recorded error that it was queued, and when", async () => {
    const { queue, history } = setup();
    const fields: ActionFields = { type: "pull.merge", summary: "Merge #160 (merge)", repo: "Org/App" };
    await history
      .record(fields, (known) =>
        queue.guard(spec(), known, async () => {
          throw limit(START + 60_000);
        }),
      )
      .catch(() => undefined);
    const [entry] = history.list({}).entries;
    expect(entry).toMatchObject({ status: "failed", summary: "Merge #160 (merge)", retryId: queue.list()[0]?.id });
    expect(history.detail(entry?.id ?? 0)?.error).toMatch(/secondary rate limit reached; queued to retry at /);
  });

  it("keeps one item per pull request and action, the newest request replacing the one before", async () => {
    const { queue } = setup();
    await queueWrite(queue, START + 60_000);
    const again = await queueWrite(queue, START + 60_000, { method: "squash" });
    await queueWrite(queue, START + 60_000, { action: "update-branch", baseRef: "main" });
    await queueWrite(queue, START + 60_000, { number: 161 });
    expect(queue.list().map((item) => [item.number, item.action, item.method])).toEqual([
      [160, "merge", "squash"],
      [160, "update-branch", "merge"],
      [161, "merge", "merge"],
    ]);
    expect(queue.list()[0]?.id).toBe(again.id);
  });

  it("retries once the limit resets, records it with the item's id, and says it merged", async () => {
    const { queue, clock, sent, history, published } = setup();
    const item = await queueWrite(queue, START + 60_000, { device: "Phone" });
    clock.now = START + 30_000;
    await queue.drain();
    expect(sent).toEqual([]);
    clock.now = START + 60_000 + RETRY_MARGIN_MS;
    await queue.drain();
    expect(sent).toHaveLength(1);
    expect(queue.list()).toMatchObject([{ id: item.id, state: "done", note: "Merged #160 (merge)" }]);
    expect(history.list({}).entries[0]).toMatchObject({
      type: "pull.merge",
      status: "ok",
      summary: "Merged #160 (merge) (retried)",
      retryId: item.id,
      device: "Phone",
    });
    // every page heard about the running and the done state
    expect(published.at(-1)?.[0]?.state).toBe("done");
    expect(published.some((items) => items[0]?.state === "running")).toBe(true);
  });

  it("does not merge a pull request merged meanwhile, and drops one with new commits", async () => {
    const merged = setup(read({ state: "MERGED" }));
    await queueWrite(merged.queue, START);
    merged.clock.now = START + RETRY_MARGIN_MS;
    await merged.queue.drain();
    expect(merged.sent).toEqual([]);
    expect(merged.queue.list()).toMatchObject([{ state: "not-needed", note: "It was merged" }]);
    expect(merged.history.list({}).entries[0]).toMatchObject({
      status: "ok",
      summary: "Did not retry merge #160 (merge): it was merged",
    });

    const moved = setup(read({ headSha: OTHER }));
    await queueWrite(moved.queue, START);
    moved.clock.now = START + RETRY_MARGIN_MS;
    await moved.queue.drain();
    expect(moved.sent).toEqual([]);
    expect(moved.queue.list()).toMatchObject([{ state: "dropped", note: /New commits/ }]);
    expect(moved.history.list({}).entries[0]).toMatchObject({ status: "failed" });
  });

  it("records a refusal of the original checks, and drops the item", async () => {
    const { queue, clock, failNext, history } = setup();
    failNext(new Refusal("It is a draft; mark it ready for review first"));
    await queueWrite(queue, START);
    clock.now = START + RETRY_MARGIN_MS;
    await queue.drain();
    expect(queue.list()).toMatchObject([{ state: "dropped", note: /draft/ }]);
    expect(history.list({}).entries[0]).toMatchObject({ status: "failed" });
  });

  it("waits for the new reset when rate-limited again, and gives up after the last attempt", async () => {
    const { queue, clock, failNext, history } = setup();
    await queueWrite(queue, START);
    for (let attempt = 2; attempt <= MAX_RETRY_ATTEMPTS; attempt++) {
      const reset = clock.now + 120_000;
      failNext(limit(reset));
      clock.now = clock.timer?.at ?? clock.now;
      await queue.drain();
      const [item] = queue.list();
      expect(item?.attempts).toBe(attempt);
      if (attempt < MAX_RETRY_ATTEMPTS) {
        expect(item).toMatchObject({ state: "waiting", note: /rate limit reached again/ });
        expect(Date.parse(item?.nextAt ?? "")).toBe(reset + RETRY_MARGIN_MS);
        expect(history.detail(history.list({}).entries[0]?.id ?? 0)?.error).toMatch(/queued to retry at/);
      } else {
        expect(item).toMatchObject({ state: "expired", note: /gave up/ });
        expect(history.detail(history.list({}).entries[0]?.id ?? 0)?.error).toMatch(/gave up after 5 tries/);
      }
    }
    expect(clock.timer).toBeNull();
  });

  it("holds the whole queue back on a rate limit, and spaces the retries", async () => {
    const { queue, clock, sent } = setup();
    await queueWrite(queue, START + 60_000, { number: 160 });
    await queueWrite(queue, START + 60_000, { number: 168 });
    await queueWrite(queue, START + 60_000, { number: 166 });
    clock.now = START + 60_000 + RETRY_MARGIN_MS;
    await queue.drain();
    expect(sent.map((item) => item.number)).toEqual([160]);
    // the next one waits for the spacing, not only for its own time
    expect(clock.timer?.at).toBe(clock.now + RETRY_SPACING_MS);
    await queue.drain();
    expect(sent).toHaveLength(1);
    clock.now += RETRY_SPACING_MS;
    await queue.drain();
    clock.now += RETRY_SPACING_MS;
    await queue.drain();
    expect(sent.map((item) => item.number)).toEqual([160, 168, 166]);
  });

  it("keeps waiting items across a restart, retrying one that was running", async () => {
    const { queue, history, clock } = setup();
    await queueWrite(queue, START + 60_000);
    const other = await queueWrite(queue, START + 60_000, { number: 161 });
    queue.cancel(other.id);
    const published: RetryItem[][] = [];
    const again = new RetryQueue(
      history,
      { setRetries: (items) => published.push(items) },
      fakeGitHub(read()).github,
      fakeTimers().timers,
    );
    // an ended one is kept too, so a page opened later can say how it ended
    expect(again.list()).toMatchObject([
      { number: 160, state: "waiting" },
      { number: 161, state: "cancelled" },
    ]);
    expect(published).toHaveLength(1);
    // clearing the history leaves the queue
    history.clear();
    expect(history.loadRetries()).toHaveLength(2);
    expect(clock.now).toBe(START);
  });

  it("ends a queued write done by hand, cancels one, and retries one now", async () => {
    const { queue, clock, sent } = setup();
    const merge = await queueWrite(queue, START + 60_000);
    const update = await queueWrite(queue, START + 60_000, { action: "update-branch", baseRef: "main" });
    const other = await queueWrite(queue, START + 60_000, { number: 161 });

    queue.settle("org/app", 160, "merge");
    expect(queue.get(merge.id)).toMatchObject({ state: "done", note: "Done by hand" });

    expect(queue.cancel(update.id)).toBe(true);
    expect(queue.cancel(update.id)).toBe(false);
    expect(queue.get(update.id)?.state).toBe("cancelled");

    expect(queue.runNow(other.id)).toBe(true);
    expect(clock.timer?.at).toBe(START + 60_000 + RETRY_MARGIN_MS);
    clock.now = START + 60_000 + RETRY_MARGIN_MS;
    await queue.drain();
    expect(sent.map((item) => item.id)).toEqual([other.id]);
    expect(queue.runNow(other.id)).toBe(false);
  });

  it("tries one asked for now first, but not before the limit resets, so no try is used up", async () => {
    const { queue, clock, sent } = setup();
    await queueWrite(queue, START + 60_000, { number: 160 });
    const later = await queueWrite(queue, START + 60_000, { number: 168 });
    for (let click = 0; click < MAX_RETRY_ATTEMPTS; click += 1) {
      expect(queue.runNow(later.id)).toBe(true);
      await queue.drain();
    }
    expect(sent).toHaveLength(0);
    expect(queue.get(later.id)).toMatchObject({ state: "waiting", attempts: 1 });
    clock.now = START + 60_000 + RETRY_MARGIN_MS;
    await queue.drain();
    expect(sent.map((item) => item.number)).toEqual([168]);
  });

  it("gives up on one that waited over a day, and drops ended items after another day", async () => {
    const { queue, clock, sent, history } = setup();
    await queueWrite(queue, START + 60_000);
    clock.now = START + RETRY_EXPIRE_MS;
    await queue.drain();
    expect(sent).toEqual([]);
    expect(queue.list()).toMatchObject([{ state: "expired", note: /over 24 hours/ }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(history.list({}).entries[0]).toMatchObject({ status: "failed", summary: "Gave up on merge #160 (merge)" });

    clock.now += ENDED_KEEP_MS - 1;
    await queueWrite(queue, clock.now + 60_000, { number: 161 });
    expect(queue.list().map((item) => item.number)).toEqual([160, 161]);
    clock.now += 1;
    await queueWrite(queue, clock.now + 60_000, { number: 162 });
    expect(queue.list().map((item) => item.number)).toEqual([161, 162]);
  });
});

describe("retry queue routes", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** An app on a board with one repo, GitHub refusing every request for its secondary rate limit. */
  function limitedApp() {
    const published: RetryItem[][] = [];
    const limits: RateLimitPause[][] = [];
    const board = {
      snapshot: { local: [], remote: { "org/app": { slug: "Org/App" } } },
      config: { hidden: [] },
      run: async () => undefined,
      setGreenMerges: () => undefined,
      setRetries: (items: RetryItem[]) => published.push(items),
      setRateLimits: (pauses: RateLimitPause[]) => limits.push(pauses),
      refreshRemote: async () => undefined,
    } as unknown as Board;
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      sent.push(`${init.method ?? "GET"} ${url.replace("https://api.github.com", "")}`);
      return new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit" }), {
        status: 403,
        headers: { "retry-after": "60" },
      });
    });
    const history = new ActionHistory(":memory:");
    const app = createApp(board, new Cache(":memory:"), {} as CiProvider, new Remote(4318, null), () => null, history);
    const post = (path: string, body: unknown) =>
      app.request(
        path,
        {
          method: "POST",
          headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        { local: true },
      );
    return { history, post, published, sent, limits };
  }

  it("answers a rate-limited merge with the queued item, records it as failed and queued, then cancels it", async () => {
    const { history, post, published, sent, limits } = limitedApp();
    const response = await post("/api/pull/merge", {
      slug: "org/app",
      number: 160,
      method: "merge",
      headSha: HEAD,
      deleteBranch: true,
    });
    expect(response.status).toBe(202);
    const answer = (await response.json()) as { queued: RetryItem; message: string };
    expect(answer.message).toMatch(/secondary rate limit reached; queued to retry at/);
    expect(answer.queued).toMatchObject({
      slug: "Org/App",
      number: 160,
      action: "merge",
      source: "pull",
      method: "merge",
      deleteBranch: true,
      state: "waiting",
    });
    // the merge itself was never sent
    expect(sent.some((line) => line.startsWith("PUT"))).toBe(false);
    // and pages are told that the limit holds requests back, and until when
    expect(limits.at(-1)).toEqual([
      { resource: "all", reached: "GitHub secondary rate limit reached", until: expect.any(String) },
    ]);
    expect(published.at(-1)).toMatchObject([{ id: answer.queued.id, state: "waiting" }]);
    expect(history.list({}).entries[0]).toMatchObject({
      type: "pull.merge",
      status: "failed",
      summary: "Merge #160 (merge)",
      retryId: answer.queued.id,
    });

    // a second rate-limited request for the same merge replaces the queued one
    const again = (await (
      await post("/api/pull/merge", { slug: "org/app", number: 160, method: "squash", headSha: HEAD })
    ).json()) as {
      queued: RetryItem;
    };
    expect(published.at(-1)).toMatchObject([{ id: again.queued.id, method: "squash" }]);

    expect((await post("/api/retries/cancel", { id: answer.queued.id })).status).toBe(400);
    expect((await post("/api/retries/cancel", { id: again.queued.id })).status).toBe(200);
    expect(published.at(-1)).toMatchObject([{ id: again.queued.id, state: "cancelled" }]);
    expect(history.list({}).entries[0]).toMatchObject({
      type: "pull.cancel-retry",
      summary: "Cancelled the queued merge #160 (squash)",
      retryId: again.queued.id,
    });
    expect((await post("/api/retries/run", { id: again.queued.id })).status).toBe(400);
  });

  it("reports a rate-limited pull request of a dependency batch as queued, with when, not as failed", async () => {
    const { post, published } = limitedApp();
    const response = await post("/api/deps/merge", {
      action: "merge",
      pulls: [{ slug: "org/app", number: 170, headSha: HEAD }],
    });
    const lines = (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const item = published.at(-1)?.[0];
    expect(item).toMatchObject({ number: 170, source: "deps", state: "waiting" });
    expect(lines[1]).toEqual({
      result: {
        path: "Org/App#170",
        name: "Org/App#170",
        ok: false,
        message: "GitHub secondary rate limit reached",
        queuedAt: item?.nextAt,
      },
    });
  });

  it("queues a rate-limited update-branch and merge when green, but not one with a rerun", async () => {
    const { post } = limitedApp();
    const update = await post("/api/pull/update-branch", {
      slug: "org/app",
      number: 168,
      headSha: HEAD,
      baseRef: "main",
    });
    expect(update.status).toBe(202);
    expect(((await update.json()) as { queued: RetryItem }).queued).toMatchObject({
      action: "update-branch",
      baseRef: "main",
    });
    const green = await post("/api/pull/merge-when-green", { slug: "org/app", number: 166, headSha: HEAD });
    expect(green.status).toBe(202);
    expect(((await green.json()) as { queued: RetryItem }).queued).toMatchObject({
      action: "auto-merge",
      source: "merge-when-green",
    });
    const rerun = await post("/api/pull/merge-when-green", {
      slug: "org/app",
      number: 165,
      headSha: HEAD,
      rerunFailed: true,
    });
    expect(rerun.status).toBe(502);
  });
});

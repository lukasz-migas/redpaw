/**
 * The retry queue (ADR 0028): GitHub writes refused for a rate limit, sent again once the limit
 * resets. Before each retry the pull request is read again, so a write already done elsewhere, or
 * no longer valid (closed, new commits, conflicts), is not sent. Retries run one at a time, spaced,
 * on a timer of the server's own, so also while every page is closed.
 */

import { DONE_BY_HAND, describeRetry, type RetryAction, type RetryItem } from "../shared/types.ts";
import { afterMergeInBackground } from "./afterMerge.ts";
import type { Board } from "./board.ts";
import { autoMergeDepPull, mergeDepPull, mergePickedPull } from "./depUpdates.ts";
import { RateLimitError } from "./github.ts";
import { type GreenMerger, readPull } from "./greenMerge.ts";
import { type ActionFields, type ActionHistory, Refusal } from "./history.ts";
import { deleteMergedBranch, enablePullAutoMerge, fetchBehind, mergeCheckedPull, updatePullBranch } from "./pulls.ts";

/** How long after a limit resets the first retry waits. */
export const RETRY_MARGIN_MS = 5_000;
/** The least time between two retries, so the queue does not set off the limit again. */
export const RETRY_SPACING_MS = 3_000;
/** Rate-limited tries, the first request included, after which an item is given up. */
export const MAX_RETRY_ATTEMPTS = 5;
/** How long an item may wait before it is given up. */
export const RETRY_EXPIRE_MS = 24 * 3_600_000;
/**
 * How long an ended item is kept, also across a restart, so a page opened later can still say what
 * happened while none was open.
 */
export const ENDED_KEEP_MS = 24 * 3_600_000;

/** What a write asked for, as the queue keeps it. */
export type RetrySpec = Omit<RetryItem, "id" | "state" | "note" | "attempts" | "nextAt" | "createdAt" | "endedAt">;

/** The time of day `ms` is, as the server's messages show it. */
const timeOf = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** Thrown in place of the RateLimitError of a write that went into the queue. */
export class Queued extends Error {
  readonly item: RetryItem;

  constructor(item: RetryItem, cause: RateLimitError) {
    super(`${cause.reached}; queued to retry at ${timeOf(Date.parse(item.nextAt))}`);
    this.item = item;
  }
}

/** A retry refused for a rate limit again; its message is what the action history records. */
class StillLimited extends Error {
  readonly limit: RateLimitError;

  constructor(limit: RateLimitError, recorded: string) {
    super(recorded);
    this.limit = limit;
  }
}

/** How a try of an item went: the state it is left in, and why. */
type Outcome = { state: RetryItem["state"]; note: string };

/** A pull request as GitHub has it now, with what deciding on a retry needs. */
export interface RetryRead {
  state: "OPEN" | "CLOSED" | "MERGED";
  headSha: string;
  isDraft: boolean;
  /** GitHub's `mergeStateStatus`, such as CLEAN, DIRTY or BEHIND. */
  mergeState: string;
  /** GitHub's auto-merge is on. */
  autoMerge: boolean;
  /** Commits behind its base, read for an update-branch only; null when not read or not known. */
  behind: number | null;
  /** redpaw already keeps it to merge when green (ADR 0025). */
  keptGreen: boolean;
}

/** What to do with a queued item, from how GitHub has the pull request now. */
export type RetryVerdict = { kind: "send" } | { kind: "not-needed"; note: string } | { kind: "dropped"; note: string };

/**
 * Whether a queued write still makes sense. One already done is no longer needed; one on a pull
 * request that is gone, closed, moved past the head the user saw, or (for a merge) a draft or in
 * conflict is dropped, so nothing the user did not see is ever sent.
 */
export function judge(item: Pick<RetryItem, "action" | "headSha">, now: RetryRead | null): RetryVerdict {
  if (!now) return { kind: "dropped", note: "GitHub no longer has it" };
  if (now.state === "MERGED") return { kind: "not-needed", note: "It was merged" };
  if (now.state === "CLOSED") return { kind: "dropped", note: "It was closed" };
  if (now.headSha !== item.headSha) {
    return {
      kind: "dropped",
      note:
        item.action === "update-branch"
          ? "New commits were pushed, which may have updated it; look again"
          : "New commits were pushed since it was asked for; look again",
    };
  }
  if (item.action === "update-branch") {
    return now.behind === 0 ? { kind: "not-needed", note: "It is up to date with its base branch" } : { kind: "send" };
  }
  if (item.action === "auto-merge" && now.autoMerge) return { kind: "not-needed", note: "Auto-merge is already on" };
  if (item.action === "auto-merge" && now.keptGreen) {
    return { kind: "not-needed", note: "It is already set to merge when its checks pass" };
  }
  if (now.isDraft) return { kind: "dropped", note: "It is a draft" };
  if (now.mergeState === "DIRTY") return { kind: "dropped", note: "It has conflicts with its base branch" };
  return { kind: "send" };
}

/** The GitHub calls the queue makes; tests pass their own. */
export interface RetryGitHub {
  read: (item: RetryItem) => Promise<RetryRead | null>;
  /** Send the write again, with the checks of where it was asked for; returns what was done. */
  send: (item: RetryItem) => Promise<string>;
}

/** The GitHub calls of the running app. */
export function retryGitHub(board: Board, history: ActionHistory, greenMerger: GreenMerger): RetryGitHub {
  return {
    read: async (item) => {
      const pull = await readPull(item.slug, item.number);
      if (!pull) return null;
      const key = `${item.slug.toLowerCase()}#${item.number}`;
      const behind =
        item.action === "update-branch" && pull.state === "OPEN" ? ((await fetchBehind([item]))[key] ?? null) : null;
      const keptGreen = greenMerger
        .list()
        .some((merge) => merge.state === "waiting" && `${merge.slug.toLowerCase()}#${merge.number}` === key);
      const { state, headSha, isDraft, mergeState, autoMerge } = pull;
      return { state, headSha, isDraft, mergeState, autoMerge, behind, keptGreen };
    },
    send: async (item) => {
      const { slug, number, headSha } = item;
      const target = { slug, number, headSha };
      const method = item.method ?? "merge";
      let done: string;
      if (item.action === "merge") {
        if (item.source === "deps") done = await mergeDepPull(target);
        else if (item.source === "picked") done = await mergePickedPull(target);
        else {
          await mergeCheckedPull(slug, number, method, headSha);
          done = `Merged #${number} (${method})`;
        }
        if (item.deleteBranch) done += `; ${await deleteMergedBranch(slug, number, headSha)}`;
        afterMergeInBackground(board, history, target, item.device);
      } else if (item.action === "update-branch") {
        await updatePullBranch(slug, number, headSha, item.baseRef ?? "");
        done = `Requested a branch update for #${number}`;
      } else if (item.source === "deps") done = await autoMergeDepPull(target);
      else if (item.source === "merge-when-green")
        done = (await greenMerger.set(slug, number, headSha, item.method)).summary;
      else {
        await enablePullAutoMerge(slug, number, method, headSha);
        done = `Turned on auto-merge for #${number} (${method})`;
      }
      void board.refreshRemote([slug], { inbox: true }).catch(() => undefined);
      return done;
    },
  };
}

/** The clock and timer the queue runs on; tests pass their own. */
export interface RetryTimers {
  now: () => number;
  set: (run: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
}

const REAL_TIMERS: RetryTimers = {
  now: () => Date.now(),
  set: (run, ms) => setTimeout(run, ms).unref(),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const sameWrite = (item: RetryItem, slug: string, number: number, action: RetryAction): boolean =>
  item.slug.toLowerCase() === slug.toLowerCase() && item.number === number && item.action === action;

const iso = (ms: number): string => new Date(ms).toISOString();

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The rate-limited writes waiting to be sent again, in the order they were queued, and those that
 * ended in the last day, all kept in `history.db`, so a restart keeps them.
 */
export class RetryQueue {
  private readonly history: ActionHistory;
  private readonly board: Pick<Board, "setRetries">;
  private readonly github: RetryGitHub;
  private readonly timers: RetryTimers;
  private items: RetryItem[] = [];
  /** Until when (ms since epoch) a rate limit holds back the whole queue. */
  private heldUntil = 0;
  /** When the last retry started. */
  private lastTryAt = 0;
  private timer: unknown = null;
  private busy: Promise<void> | null = null;

  constructor(
    history: ActionHistory,
    board: Pick<Board, "setRetries">,
    github: RetryGitHub,
    timers: RetryTimers = REAL_TIMERS,
  ) {
    this.history = history;
    this.board = board;
    this.github = github;
    this.timers = timers;
    try {
      // one still running when redpaw stopped never got an answer it could act on: tried again
      this.items = (history.loadRetries() as RetryItem[]).map((item) =>
        item.state === "running" ? { ...item, state: "waiting" } : item,
      );
    } catch (error) {
      console.error(`Could not read the retry queue: ${message(error)}`);
    }
    if (this.items.length > 0) {
      this.publish();
      this.schedule();
    }
  }

  /** The queued items and those that ended in the last day, as copies. */
  list(): RetryItem[] {
    return this.items.map((item) => ({ ...item }));
  }

  /** The item with this id, as a copy, or null. */
  get(id: string): RetryItem | null {
    const item = this.items.find((candidate) => candidate.id === id);
    return item ? { ...item } : null;
  }

  /**
   * Run the work of a write that may be queued. When it is refused for a rate limit, it is queued,
   * `fields.retry` names the item for the action history, and `Queued` is thrown in its place.
   * GitHub changed nothing on a rate-limit refusal, so the retry cannot do anything twice.
   */
  async guard<T>(spec: RetrySpec, fields: ActionFields, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof RateLimitError)) throw error;
      const item = this.enqueue(spec, error);
      fields.retry = item.id;
      throw new Queued(item, error);
    }
  }

  /** Queue a write refused for a rate limit, in place of the same write queued before. */
  enqueue(spec: RetrySpec, error: RateLimitError): RetryItem {
    const now = this.timers.now();
    this.heldUntil = Math.max(this.heldUntil, error.until);
    this.items = this.items.filter(
      (item) => !(item.state === "waiting" && sameWrite(item, spec.slug, spec.number, spec.action)),
    );
    const item: RetryItem = {
      ...spec,
      id: crypto.randomUUID(),
      state: "waiting",
      note: error.reached,
      attempts: 1,
      nextAt: iso(Math.max(now, this.heldUntil) + RETRY_MARGIN_MS),
      createdAt: iso(now),
      endedAt: null,
    };
    this.items.push(item);
    this.changed();
    return { ...item };
  }

  /** The same write was done by hand: a queued one of it ends as done. */
  settle(slug: string, number: number, action: RetryAction): void {
    const waiting = this.items.filter((item) => item.state === "waiting" && sameWrite(item, slug, number, action));
    for (const item of waiting) this.end(item, "done", DONE_BY_HAND);
    if (waiting.length > 0) this.changed();
  }

  /** Whether a queued merge, or turning on auto-merge, is being sent again right now. */
  isMerging(slug: string, number: number): boolean {
    return this.items.some(
      (item) =>
        item.state === "running" &&
        (sameWrite(item, slug, number, "merge") || sameWrite(item, slug, number, "auto-merge")),
    );
  }

  /**
   * The pull request is getting another base branch: end its queued merges, which were asked for
   * with the old one. A branch update checks its base itself. False when there was none.
   */
  dropMerges(slug: string, number: number): boolean {
    const waiting = this.items.filter(
      (item) =>
        item.state === "waiting" &&
        (sameWrite(item, slug, number, "merge") || sameWrite(item, slug, number, "auto-merge")),
    );
    for (const item of waiting) this.end(item, "dropped", "Its base branch was changed");
    if (waiting.length > 0) this.changed();
    return waiting.length > 0;
  }

  /** Cancel a waiting item; false when it is not waiting. */
  cancel(id: string): boolean {
    const item = this.items.find((candidate) => candidate.id === id);
    if (item?.state !== "waiting") return false;
    this.end(item, "cancelled", "Cancelled");
    this.changed();
    return true;
  }

  /**
   * Try a waiting item first, as soon as the rate limit and the spacing allow; false when it is not
   * waiting. A limit still in force is waited for: a try before it resets would only be refused
   * again, and count as one of the item's tries.
   */
  runNow(id: string): boolean {
    const item = this.items.find((candidate) => candidate.id === id);
    if (item?.state !== "waiting") return false;
    item.nextAt = iso(this.timers.now());
    this.changed();
    return true;
  }

  /** Try the first item that is due, if any, then set the timer for the next. Resolves when that try is done. */
  drain(): Promise<void> {
    if (!this.busy) {
      this.busy = this.tryNext()
        .catch((error: unknown) => console.error(`The retry queue failed: ${message(error)}`))
        .finally(() => {
          this.busy = null;
          this.schedule();
        });
    }
    return this.busy;
  }

  /** When an item may be tried: its own time, after any limit holding back the queue, and spaced from the last try. */
  private dueAt(item: RetryItem): number {
    return Math.max(Date.parse(item.nextAt), this.heldUntil + RETRY_MARGIN_MS, this.lastTryAt + RETRY_SPACING_MS);
  }

  private schedule(): void {
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
    if (this.busy) return; // set again once the try under way ends
    const waiting = this.items.filter((item) => item.state === "waiting");
    if (waiting.length === 0) return;
    const due = Math.min(...waiting.map((item) => this.dueAt(item)));
    this.timer = this.timers.set(
      () => {
        this.timer = null;
        void this.drain();
      },
      Math.max(0, due - this.timers.now()),
    );
  }

  private async tryNext(): Promise<void> {
    const now = this.timers.now();
    for (const item of this.items) {
      if (item.state === "waiting" && now - Date.parse(item.createdAt) >= RETRY_EXPIRE_MS) this.expire(item);
    }
    const due = this.items
      .filter((item) => item.state === "waiting" && this.dueAt(item) <= now)
      // on a tie (a limit holding back all of them), the earliest asked for, such as one asked to run now
      .sort((a, b) => this.dueAt(a) - this.dueAt(b) || Date.parse(a.nextAt) - Date.parse(b.nextAt))[0];
    if (due) await this.attempt(due);
    else this.changed();
  }

  /** Give up an item that waited too long, with an entry in the action history saying so. */
  private expire(item: RetryItem): void {
    const why = "It waited over 24 hours";
    this.end(item, "expired", `Gave up: ${why.toLowerCase()}`);
    void this.history
      .record({ ...this.fieldsOf(item), summary: `Gave up on ${describeRetry(item)}` }, async (fields) => {
        fields.error = why;
      })
      .catch(() => undefined);
  }

  /** Read the pull request again, then send the write, or end it; recorded in the action history. */
  private async attempt(item: RetryItem): Promise<void> {
    item.state = "running";
    item.note = "Sending it again";
    this.lastTryAt = this.timers.now();
    this.changed();
    let outcome: Outcome;
    try {
      outcome = await this.history.record(this.fieldsOf(item), (fields) => this.retry(item, fields));
    } catch (error) {
      outcome =
        error instanceof StillLimited ? this.limited(item, error.limit) : { state: "dropped", note: message(error) };
    }
    if (outcome.state === "waiting") {
      item.state = "waiting";
      item.note = outcome.note;
      item.nextAt = iso(this.heldUntil + RETRY_MARGIN_MS);
    } else this.end(item, outcome.state, outcome.note);
    this.changed();
  }

  /**
   * The work of one retry, run inside its action history entry. Throws to record a failure: the
   * reason it was dropped, or StillLimited, whose message says when it is tried again.
   */
  private async retry(item: RetryItem, fields: ActionFields): Promise<Outcome> {
    try {
      const verdict = judge(item, await this.github.read(item));
      if (verdict.kind === "dropped") throw new Error(verdict.note);
      if (verdict.kind === "not-needed") {
        fields.summary = `Did not retry ${describeRetry(item)}: ${verdict.note.toLowerCase()}`;
        return { state: "not-needed", note: verdict.note };
      }
      const done = await this.github.send(item);
      fields.summary = `${done} (retried)`;
      return { state: "done", note: done };
    } catch (error) {
      // the retry was asked for, so a Refusal is recorded too: the history says why it did not go
      if (error instanceof Refusal) throw new Error(error.message);
      if (!(error instanceof RateLimitError)) throw error;
      this.heldUntil = Math.max(this.heldUntil, error.until);
      item.attempts += 1;
      throw new StillLimited(
        error,
        item.attempts >= MAX_RETRY_ATTEMPTS
          ? `${error.reached}; gave up after ${item.attempts} tries`
          : `${error.reached}; queued to retry at ${timeOf(this.heldUntil + RETRY_MARGIN_MS)}`,
      );
    }
  }

  /** What a retry refused for a rate limit again leads to: another wait, or giving up. */
  private limited(item: RetryItem, limit: RateLimitError): Outcome {
    return item.attempts >= MAX_RETRY_ATTEMPTS
      ? { state: "expired", note: `${limit.reached} on each of ${item.attempts} tries; gave up` }
      : { state: "waiting", note: `${limit.reached} again` };
  }

  private fieldsOf(item: RetryItem): ActionFields {
    return {
      type: `pull.${item.action}`,
      summary: `Retried ${describeRetry(item)}`,
      repo: item.slug,
      target: `#${item.number}`,
      link: { page: "pull", slug: item.slug, number: item.number },
      device: item.device,
      batch: item.batchId ? { id: item.batchId, label: item.batchLabel ?? "" } : null,
      retry: item.id,
    };
  }

  private end(item: RetryItem, state: RetryItem["state"], note: string): void {
    item.state = state;
    item.note = note;
    item.endedAt = iso(this.timers.now());
  }

  /** Drop what ended over a day ago, keep the rest, tell the pages, and set the timer. */
  private changed(): void {
    const now = this.timers.now();
    this.items = this.items.filter((item) => !item.endedAt || now - Date.parse(item.endedAt) < ENDED_KEEP_MS);
    try {
      this.history.saveRetries(this.items);
    } catch (error) {
      console.error(`Could not save the retry queue: ${message(error)}`);
    }
    this.publish();
    this.schedule();
  }

  private publish(): void {
    this.board.setRetries(this.list());
  }
}

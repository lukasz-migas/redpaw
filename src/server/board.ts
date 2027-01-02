/** Holds the current snapshot and keeps it fresh by polling while someone is watching. */

import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { localKey, remoteKey } from "../shared/board.ts";
import type { LocalChanges, RemoteChanges, SnapshotPatch } from "../shared/snapshotPatch.ts";
import type {
  Config,
  GreenMerge,
  IssueNotificationFeed,
  LocalRepo,
  PinState,
  QueueMark,
  RateLimitPause,
  ReleaseRun,
  RemoteRepo,
  RepoRead,
  RetryItem,
  RunSummary,
  Snapshot,
} from "../shared/types.ts";
import type { CiProvider } from "./ci.ts";
import type { Cache } from "./config.ts";
import { saveConfig } from "./config.ts";
import { LocalScanner, type LocalScope } from "./git.ts";
import { backgroundFetch } from "./gitActions.ts";
import { fetchInbox, fetchIssueNotifications, fetchRepos } from "./github.ts";
import { GitWatcher } from "./gitWatch.ts";

const TICK_MS = 5_000;
/** Status of every known worktree; the clone layout is reused unless something shows it changed. */
const LOCAL_EVERY_MS = 10_000;
const HIDDEN_LOCAL_EVERY_MS = 30_000;
/** Read every clone from scratch, for layout changes that leave no cheap trace (see LocalScanner). */
const LOCAL_FULL_EVERY_MS = 300_000;
const REMOTE_EVERY_MS = 180_000;
const PINS_EVERY_MS = 20_000;
/**
 * A poll that only moved the times of the GitHub overview saves it at most this often, so the
 * "updated ... ago" and the read times release runs go by (remoteReadOf) lag this much at most
 * after a restart, without writing the whole overview to cache.db on every poll.
 */
const SNAPSHOT_SAVE_EVERY_MS = 15 * 60_000;
/** A pin whose last run changed this recently still counts as active, since a follow-up run is likely. */
const PIN_RECENT_MS = 10 * 60_000;
/** A pin with no change for this long is quiet and read least often. */
const PIN_QUIET_MS = 60 * 60_000;
/**
 * A seen mark of an item missing from the inbox is kept until the change it marks is this old, so
 * an item that is left out of one read (a failed scan, a capped search) does not come back unseen.
 */
const SEEN_KEEP_MS = 90 * 24 * 3_600_000;
/** Queue items marked done or snoozed that are remembered, newest first. */
const QUEUE_MARKS = 1_000;
/**
 * While every open page is hidden (a background tab, a phone left on the page), the overview is
 * read this often and no pin more often than HIDDEN_PINS_EVERY_MS, so a forgotten tab does not use
 * up the GitHub rate limit; alerts still come, only later.
 */
const HIDDEN_REMOTE_EVERY_MS = 10 * 60_000;
const HIDDEN_PINS_EVERY_MS = 60_000;
/**
 * Background fetches at once (ADR 0030), out of the four network git processes, so a fetch or pull
 * the user starts never waits behind a whole round of them.
 */
const AUTO_FETCH_AT_ONCE = 2;
/** A clone whose background fetch failed (VPN off, remote gone) waits at least this long for the next try. */
const AUTO_FETCH_RETRY_MS = 30 * 60_000;

/**
 * How long to wait before reading a pin from GitHub again, from its runs as last read: every 20
 * seconds while a run is queued or in progress or the last change was under 10 minutes ago, every
 * minute after that, and every 3 minutes once nothing has changed for an hour (or it has no runs).
 */
export function pinInterval(runs: RunSummary[], now: number): number {
  if (runs.some((run) => run.status !== "completed")) return PINS_EVERY_MS;
  const changed = Math.max(0, ...runs.map((run) => Date.parse(run.updatedAt) || 0));
  if (now - changed < PIN_RECENT_MS) return PINS_EVERY_MS;
  if (now - changed < PIN_QUIET_MS) return 60_000;
  return REMOTE_EVERY_MS;
}

/** The independently refreshed parts of the snapshot. */
export type Slice = "local" | "remote" | "pins" | "issueNotifications";
type Listener = (patch: SnapshotPatch) => void;
type ReadScope = true | string[];

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Log a refresh that failed in the background; an unhandled rejection would stop the server. */
function logFailure(what: string): (error: unknown) => void {
  return (error) => console.error(`Refreshing ${what} failed: ${message(error)}`);
}

/**
 * Whether a new slice value equals the one held, as their JSON would. A list or a record is
 * compared item by item, and an item that is the very object held is equal without being
 * serialised: GitHub reads keep the objects of unchanged repos (snapshot objects are never changed
 * in place), so a poll that changed one repo of 200 serialises that one, not the whole board.
 * As in JSON, a record key holding `undefined` is left out and `undefined` in a list is null.
 */
export function sameValue(next: unknown, held: unknown): boolean {
  if (next === held) return true;
  const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
  if (Array.isArray(next) && Array.isArray(held)) {
    return next.length === held.length && next.every((item, index) => same(item ?? null, held[index] ?? null));
  }
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  if (isRecord(next) && isRecord(held)) {
    const keys = Object.keys(next).filter((key) => next[key] !== undefined);
    const heldKeys = Object.keys(held).filter((key) => held[key] !== undefined);
    // in the same order, as JSON would compare them
    return (
      keys.length === heldKeys.length &&
      keys.every((key, index) => key === heldKeys[index] && same(next[key], held[key]))
    );
  }
  return same(next, held);
}

/** The clones that differ from those held, with every path when a clone came, went or moved; null when none did. */
function localChanges(next: LocalRepo[], held: LocalRepo[]): LocalChanges | null {
  const before = new Map(held.map((repo) => [repo.path, repo]));
  const changed = next.filter((repo) => !sameValue(repo, before.get(repo.path)));
  const moved = next.length !== held.length || next.some((repo, index) => repo.path !== held[index]?.path);
  if (moved) return { changed, paths: next.map((repo) => repo.path) };
  return changed.length > 0 ? { changed } : null;
}

/** The GitHub repos that differ from those held, and the keys of those gone; null when none did. */
function remoteChanges(next: Record<string, RemoteRepo>, held: Record<string, RemoteRepo>): RemoteChanges | null {
  const changed = Object.entries(next).filter(([key, repo]) => repo !== undefined && !sameValue(repo, held[key]));
  const removed = Object.keys(held).filter((key) => held[key] !== undefined && next[key] === undefined);
  return changed.length > 0 || removed.length > 0 ? { changed: Object.fromEntries(changed), removed } : null;
}

/**
 * What to send to the open pages for a refresh that produced `patch` while they hold `held`: only
 * the parts that changed, the clones and GitHub repos per repo, plus any timestamp, so an
 * unchanged slice still moves its "updated ... ago". Null when there is nothing to send.
 */
export function patchFor(held: Snapshot, patch: Partial<Snapshot>): SnapshotPatch | null {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(patch) as (keyof Snapshot)[]) {
    if (key === "local") {
      const changes = localChanges(patch.local ?? [], held.local);
      if (changes) out.localChanges = changes;
    } else if (key === "remote") {
      const changes = remoteChanges(patch.remote ?? {}, held.remote);
      if (changes) out.remoteChanges = changes;
    } else if (key.endsWith("At") || !sameValue(patch[key], held[key])) out[key] = patch[key];
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * The clones of the last scan that the settings still list, to show on start until the first scan
 * is done. One reached through a symlinked root is left out, and comes with that scan.
 */
function savedLocal(cache: Cache, { roots, repos, excluded }: Config): LocalRepo[] {
  const listed = (path: string) => repos.includes(path) || roots.includes(dirname(path));
  return (cache.get<LocalRepo[]>("local") ?? []).filter(
    (repo) =>
      !excluded.includes(repo.path) && (listed(repo.path) || repo.worktrees.some((worktree) => listed(worktree.path))),
  );
}

export class Board {
  snapshot: Snapshot;
  config: Config;
  private readonly cache: Cache;
  private readonly ci: CiProvider;
  private readonly listeners = new Set<Listener>();
  /** Listeners whose page is hidden; see HIDDEN_REMOTE_EVERY_MS. */
  private readonly hidden = new Set<Listener>();
  private readonly busy = new Set<Slice>();
  private readonly lastRun: Record<Slice, number> = { local: 0, remote: 0, pins: 0, issueNotifications: 0 };
  private readonly queue: Record<Slice, Promise<void>> = {
    local: Promise.resolve(),
    remote: Promise.resolve(),
    pins: Promise.resolve(),
    issueNotifications: Promise.resolve(),
  };
  private timer: NodeJS.Timeout | null = null;
  /** GitHub polls are waiting for the local scan in progress to supply the repo list. */
  private githubQueued = false;
  private readonly scanner = new LocalScanner();
  private readonly watcher = new GitWatcher((path) => {
    // while every page is hidden the slower poll is enough
    if (this.seen) this.refreshLocal([path], "clone").catch(logFailure(path));
  });
  private lastFullScan = 0;
  /** The next local run reads every clone from scratch. */
  private fullScanDue = true;
  /** When each pin (by id) was last read from GitHub, for the backoff of idle pins. */
  private readonly pinReadAt = new Map<string, number>();
  /** The next pins run reads every pin, not only those due: someone asked for it. */
  private pinsForced = false;
  /** A refreshRemote run that is queued but not started; later calls add their repos to it. */
  private waitingRemote: {
    slugs: Map<string, string>;
    searchRefreshes: Map<string, string>;
    inbox: boolean;
    done: Promise<void>;
  } | null = null;
  /** Manual refreshes of the same repo share the in-flight work. */
  private readonly repoRefreshes = new Map<string, Promise<void>>();
  /** When the GitHub overview was last written to cache.db (0: not since the start). */
  private snapshotSavedAt = 0;
  /** When each clone (by path) last started a background fetch (ADR 0030). */
  private readonly fetchedAt = new Map<string, number>();
  /** Clones whose last background fetch failed; they wait AUTO_FETCH_RETRY_MS. */
  private readonly fetchFailed = new Set<string>();
  /** Clones being fetched in the background. */
  private readonly fetching = new Set<string>();
  /** Clones to fetch at the next tick, whatever their interval: GitHub showed their default branch moved. */
  private readonly fetchSoon = new Set<string>();
  /** Merge when green (ADR 0025), read on the polling ticks; it sets itself here. */
  greenMerger: { tick(seen: boolean): void } | null = null;

  constructor(config: Config, cache: Cache, ci: CiProvider) {
    this.config = config;
    this.cache = cache;
    this.ci = ci;
    // Start from the last clones and GitHub data seen, so the board is populated before the first
    // scan and fetch return.
    const local = savedLocal(cache, config);
    const localReads = cache.get<Record<string, RepoRead>>("localReads") ?? {};
    const saved = cache.get<Partial<Snapshot>>("snapshot");
    this.snapshot = {
      viewer: saved?.viewer ?? null,
      local,
      remote: saved?.remote ?? {},
      pins: saved?.pins ?? [],
      inbox: saved?.inbox ?? [],
      inboxLeftOut: saved?.inboxLeftOut ?? 0,
      inboxError: null,
      inboxSeen: cache.get<Record<string, string>>("inboxSeen") ?? {},
      queueMarks: cache.get<Record<string, QueueMark>>("queueMarks") ?? {},
      githubError: null,
      localAt: null,
      remoteAt: saved?.remoteAt ?? null,
      pinsAt: saved?.pinsAt ?? null,
      localReads: Object.fromEntries(
        Object.entries(localReads).map(([path, read]) => [path, { ...read, cached: true }]),
      ),
      remoteReads: Object.fromEntries(
        Object.entries(saved?.remote ?? {}).map(([key, repo]) => {
          const previous = saved?.remoteReads?.[key];
          return [
            key,
            {
              at: previous ? previous.at : repo.error || repo.stale ? null : (saved?.remoteAt ?? null),
              cached: !repo.error,
              error: previous?.error ?? repo.stale ?? repo.error,
            },
          ];
        }),
      ),
      releaseRun: null,
      greenMerges: [],
      retries: [],
      rateLimits: [],
    };
  }

  /** Put the GitHub rate limits used up (ADR 0028) in the snapshot and send them to every open page. */
  setRateLimits(rateLimits: RateLimitPause[]): void {
    this.snapshot.rateLimits = rateLimits;
    for (const listener of this.listeners) listener({ rateLimits });
  }

  /** Put the retry queue (ADR 0028) in the snapshot and send it to every open page. */
  setRetries(retries: RetryItem[]): void {
    this.snapshot.retries = retries;
    for (const listener of this.listeners) listener({ retries });
  }

  /** Put the pull requests set to merge when green (ADR 0025) in the snapshot and send them to every open page. */
  setGreenMerges(greenMerges: GreenMerge[]): void {
    this.snapshot.greenMerges = greenMerges;
    for (const listener of this.listeners) listener({ greenMerges });
  }

  /** Put the release run (ADR 0021) in the snapshot and send it to every open page. */
  setReleaseRun(run: ReleaseRun | null): void {
    this.snapshot.releaseRun = run;
    for (const listener of this.listeners) listener({ releaseRun: run });
  }

  /** Receive patches as slices change. Polling runs only while there is at least one listener. */
  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    if (!this.timer) {
      this.timer = setInterval(() => this.tick(), TICK_MS);
      this.tick();
    }
    return () => {
      this.listeners.delete(listener);
      this.hidden.delete(listener);
      if (this.listeners.size === 0 && this.timer) {
        clearInterval(this.timer);
        this.timer = null;
        this.watcher.close();
      }
    };
  }

  /**
   * Replace the settings and persist them. The refresh that follows runs in the background; it is
   * left out when only the saved attention filters, the repo groups or the background fetch
   * settings changed, which the board does not read.
   */
  setConfig(config: Config): void {
    const withoutFilters = (settings: Config) =>
      JSON.stringify({ ...settings, attentionFilters: [], groups: [], autoFetch: true, autoFetchMinutes: 0 });
    const refresh = withoutFilters(config) !== withoutFilters(this.config);
    this.config = config;
    saveConfig(config);
    if (refresh) this.refresh().catch(logFailure("the board"));
  }

  /**
   * Refresh the board now, local state first because the GitHub repo list depends on it. The
   * overview and pins run even if the local scan fails. Issue alerts refresh in the background.
   */
  async refresh(): Promise<void> {
    this.fullScanDue = true;
    const local = await Promise.allSettled([this.run("local")]);
    this.run("issueNotifications").catch(logFailure("issue notifications"));
    const rest = await Promise.allSettled([this.run("remote"), this.run("pins")]);
    const failed = [...local, ...rest].find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  }

  /**
   * Say whether the page of a listener is shown. While no page is, GitHub is polled less often;
   * once one is shown again, whatever is overdue is read at the next tick.
   */
  setVisible(listener: Listener, visible: boolean): void {
    if (!this.listeners.has(listener)) return;
    if (visible) this.hidden.delete(listener);
    else this.hidden.add(listener);
  }

  /** Some open page is shown, so GitHub is polled at the full rate. */
  private get seen(): boolean {
    return this.hidden.size < this.listeners.size;
  }

  private tick(): void {
    const now = Date.now();
    const due = (slice: Slice, every: number) => !this.busy.has(slice) && now - this.lastRun[slice] >= every;
    const seen = this.seen;
    const remoteEvery = seen ? REMOTE_EVERY_MS : HIDDEN_REMOTE_EVERY_MS;
    const localEvery = seen ? LOCAL_EVERY_MS : HIDDEN_LOCAL_EVERY_MS;
    // Both polls need the repo list from the local scan. Once they have it, each publishes as soon as it finishes.
    const canRead = !this.busy.has("local") && !this.githubQueued;
    const remoteDue = canRead && due("remote", remoteEvery);
    const notificationsDue = canRead && due("issueNotifications", remoteEvery);
    const scan = due("local", localEvery) ? this.run("local").catch(logFailure("local repos")) : Promise.resolve();
    if (remoteDue || notificationsDue) {
      this.githubQueued = true;
      void scan.then(() => {
        this.githubQueued = false;
        if (remoteDue) this.run("remote").catch(logFailure("GitHub data"));
        if (notificationsDue) this.run("issueNotifications").catch(logFailure("issue notifications"));
      });
    }
    // with nothing pinned, one run is enough for the page to stop waiting for pins and to drop pin
    // states left from pins taken out of config.json; a settings change that adds or removes a pin
    // refreshes every slice anyway
    const pinsWanted = this.config.pins.length > 0 || this.snapshot.pins.length > 0 || this.snapshot.pinsAt === null;
    if (pinsWanted && due("pins", PINS_EVERY_MS)) this.run("pins", true).catch(logFailure("pinned workflows"));
    this.greenMerger?.tick(this.seen);
    this.autoFetch(seen, now);
  }

  /**
   * Fetch clones in the background (ADR 0030), so commits pushed from elsewhere show as behind:
   * first those whose default branch GitHub showed moving, then the ones fetched longest ago
   * once their interval is up, slower while every page is hidden. Hidden repos are left out. The
   * local poll then reads the new ahead and behind counts.
   */
  private autoFetch(seen: boolean, now: number): void {
    // clones shown from the last run may be gone; the first scan says
    if (this.snapshot.localAt === null) return;
    if (!this.config.autoFetch) {
      this.fetchSoon.clear();
      return;
    }
    const every = Math.max(this.config.autoFetchMinutes * 60_000, seen ? 0 : HIDDEN_REMOTE_EVERY_MS);
    const hidden = new Set(this.config.hidden);
    const last = (path: string) => this.fetchedAt.get(path) ?? 0;
    const due = this.snapshot.local
      .filter((repo) => repo.origin && !repo.error && !hidden.has(localKey(repo)) && !this.fetching.has(repo.path))
      .filter((repo) => {
        const since = now - last(repo.path);
        // a moved default branch skips the interval, but not the wait after a failure
        if (this.fetchFailed.has(repo.path)) return since >= Math.max(every, AUTO_FETCH_RETRY_MS);
        return this.fetchSoon.has(repo.path) || since >= every;
      })
      .sort(
        (a, b) =>
          Number(this.fetchSoon.has(b.path)) - Number(this.fetchSoon.has(a.path)) || last(a.path) - last(b.path),
      );
    for (const repo of due.slice(0, Math.max(0, AUTO_FETCH_AT_ONCE - this.fetching.size))) {
      this.fetchInBackground(repo.path, now);
    }
  }

  /** Fetch one clone in the background. A failure is only logged: nobody asked for this fetch. */
  private fetchInBackground(path: string, now: number): void {
    this.fetching.add(path);
    this.fetchSoon.delete(path);
    this.fetchedAt.set(path, now);
    backgroundFetch(path)
      .then(
        () => this.fetchFailed.delete(path),
        (error: unknown) => {
          this.fetchFailed.add(path);
          console.error(`Fetching ${path} in the background failed: ${message(error)}`);
        },
      )
      .finally(() => this.fetching.delete(path));
  }

  /**
   * Mark for a fetch at the next tick the clones of each repo whose default branch moved on GitHub
   * since the last poll, a push from another device perhaps (ADR 0030). Only the poll calls it: a
   * read of single repos mostly follows a write of redpaw's own, such as a merge, whose after-merge
   * pull would otherwise meet a background fetch of the same clone and fail on a ref lock.
   */
  private noteMovedDefaults(next: Record<string, RemoteRepo> | undefined): void {
    if (!next || !this.config.autoFetch) return;
    for (const [key, repo] of Object.entries(next)) {
      const before = this.snapshot.remote[key]?.defaultBranchSha;
      if (!before || !repo.defaultBranchSha || before === repo.defaultBranchSha) continue;
      for (const local of this.snapshot.local) if (local.slug?.toLowerCase() === key) this.fetchSoon.add(local.path);
    }
  }

  /**
   * Refresh one slice, for example "local" after a commit. Calls for the same slice are
   * serialised, so a refresh always sees the latest config and the latest state on disk.
   * Only a pins refresh `fromTick` (the polling timer) skips the idle pins that are not due yet;
   * any other call reads every pin.
   */
  run(slice: Slice, fromTick = false): Promise<void> {
    if (slice === "pins" && !fromTick) this.pinsForced = true;
    return this.enqueue(slice, () => this[slice](), true);
  }

  /**
   * Refresh only the clones that own the given worktree or clone paths, after a local action, as
   * far as `scope` says. It queues with the other local refreshes and leaves the polling schedule
   * and "updated ... ago" alone, because the rest of the board was not looked at.
   */
  refreshLocal(paths: string[], scope: LocalScope): Promise<void> {
    const targets = () =>
      this.snapshot.local
        .filter((repo) => paths.includes(repo.path) || repo.worktrees.some((tree) => paths.includes(tree.path)))
        .map((repo) => repo.path);
    return this.enqueue(
      "local",
      async () => {
        // the scanner knows no clones before its first scan, which reads these too
        if (this.snapshot.localAt === null) return this.local();
        const read = new Set(scope === "worktree" ? [] : targets());
        const local = await this.scanner.refresh(paths, scope);
        this.watchClones();
        return this.localPatch(local, read);
      },
      false,
      targets,
    );
  }

  /** Refresh the repo row's clones and GitHub overview without polling the rest of the board. */
  refreshRepo(key: string): Promise<void> | null {
    const running = this.repoRefreshes.get(key);
    if (running) return running;
    const paths = this.snapshot.local.filter((repo) => localKey(repo) === key).map((repo) => repo.path);
    const slug = this.boardSlugs().get(key);
    if (!paths.length && !slug) return null;
    const reads = [
      ...(paths.length ? [this.refreshLocal(paths, "layout")] : []),
      ...(slug ? [this.refreshRemote([slug], { searchRefresh: randomUUID() })] : []),
    ];
    const done = Promise.allSettled(reads)
      .then((results) => {
        const failed = results.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
      })
      .finally(() => this.repoRefreshes.delete(key));
    this.repoRefreshes.set(key, done);
    return done;
  }

  /**
   * Read only some repos from GitHub, as a release run waiting for their CI does (ADR 0021), and
   * merge them into the board. One small query instead of the whole poll, without the fingerprint
   * query first, since a change is expected; like refreshLocal, it leaves the polling schedule and
   * "updated ... ago" alone. Calls made while one is still waiting in the queue join it, so a burst
   * of writes (labelling ten issues) reads GitHub once. Repos no longer on the board are left out.
   * With `inbox` (after a write of the viewer's, which may settle an inbox item) the inbox is read
   * again too. A read that gets through clears the GitHub error of the last poll.
   */
  refreshRemote(
    slugs: string[],
    { inbox = false, searchRefresh }: { inbox?: boolean; searchRefresh?: string } = {},
  ): Promise<void> {
    if (slugs.length === 0) return Promise.resolve();
    // a repo renamed on GitHub is asked for by its new name, and read and kept under the board's
    const known = this.boardSlugs();
    const keys = slugs.map((slug) => {
      const key = remoteKey(this.snapshot.remote, slug);
      return [key, key === slug.toLowerCase() ? slug : (known.get(key) ?? slug)] as const;
    });
    const waiting = this.waitingRemote;
    if (waiting) {
      for (const [key, slug] of keys) {
        waiting.slugs.set(key, slug);
        if (searchRefresh) waiting.searchRefreshes.set(key, searchRefresh);
      }
      waiting.inbox ||= inbox;
      return waiting.done;
    }
    const pending = {
      slugs: new Map(keys),
      searchRefreshes: new Map(searchRefresh ? keys.map(([key]) => [key, searchRefresh]) : []),
      inbox,
    };
    const done = this.enqueue(
      "remote",
      async () => {
        // started: a later call queues a run of its own, since this one may have read its repo already
        this.waitingRemote = null;
        const onBoard = this.boardSlugs();
        const wanted = [...pending.slugs].filter(([key]) => onBoard.has(key)).map(([, slug]) => slug);
        const items = pending.inbox ? this.inbox([...onBoard.values()]) : null;
        const patch = wanted.length > 0 ? await this.readRepos(wanted, false, pending.searchRefreshes) : {};
        return items ? this.withSeen({ ...patch, ...(await items) }) : patch;
      },
      false,
      () => [...pending.slugs.keys()],
    );
    this.waitingRemote = { ...pending, done };
    return done;
  }

  /**
   * When every one of the given repos was last read from GitHub, by a poll or by refreshRemote: the
   * oldest of their reads, as epoch milliseconds (0 when one was never read).
   */
  remoteReadOf(slugs: string[]): number {
    return Math.min(...slugs.map((slug) => Date.parse(this.snapshot.remoteReads?.[slug.toLowerCase()]?.at ?? "") || 0));
  }

  /** The repos the board reads from GitHub, by lower-cased slug: clones with a GitHub origin and the remote-only ones. */
  private boardSlugs(): Map<string, string> {
    const slugs = new Map<string, string>();
    for (const repo of this.snapshot.local) if (repo.slug) slugs.set(repo.slug.toLowerCase(), repo.slug);
    for (const slug of this.config.remoteOnly) slugs.set(slug.toLowerCase(), slug);
    return slugs;
  }

  private enqueue(
    slice: Slice,
    produce: () => Promise<Partial<Snapshot>>,
    scheduled: boolean,
    scope?: () => ReadScope,
  ): Promise<void> {
    const next = this.queue[slice].then(() => this.runNow(slice, produce, scheduled, scope?.() ?? true));
    this.queue[slice] = next.catch(() => undefined);
    return next;
  }

  private async runNow(
    slice: Slice,
    produce: () => Promise<Partial<Snapshot>>,
    scheduled: boolean,
    scope: ReadScope,
  ): Promise<void> {
    this.busy.add(slice);
    if (scheduled) this.lastRun[slice] = Date.now();
    const reading = slice === "local" ? "localReading" : slice === "remote" ? "remoteReading" : null;
    try {
      if (reading) this.publish({ [reading]: scope });
      const patch = await produce();
      if (reading) patch[reading] = null;
      const out = this.publish(patch);
      // the whole GitHub overview is written again when more than its times moved, or when the saved
      // times are getting old (SNAPSHOT_SAVE_EVERY_MS)
      const changed =
        out && Object.keys(out).some((key) => !key.endsWith("At") && key !== "remoteReads" && key !== reading);
      const timesOld =
        out &&
        ("remoteAt" in out || "remoteReads" in out || "pinsAt" in out) &&
        Date.now() - this.snapshotSavedAt >= SNAPSHOT_SAVE_EVERY_MS;
      if ((slice === "remote" || slice === "pins") && (changed || timesOld)) {
        const { viewer, remote, pins, inbox, inboxLeftOut, remoteAt, pinsAt, remoteReads } = this.snapshot;
        this.cache.set("snapshot", { viewer, remote, pins, inbox, inboxLeftOut, remoteAt, pinsAt, remoteReads });
        this.snapshotSavedAt = Date.now();
      }
      if (slice === "local" && out) {
        try {
          if (out.localChanges) this.cache.set("local", this.snapshot.local);
          if (out.localReads) this.cache.set("localReads", this.snapshot.localReads);
        } catch (error) {
          logFailure("cached local repos")(error);
        }
      }
      if (out && "inboxSeen" in out) this.cache.set("inboxSeen", this.snapshot.inboxSeen);
    } catch (error) {
      if (slice === "local") {
        const reason = message(error);
        const local = this.snapshot.local.map((repo) =>
          scope === true || scope.includes(repo.path) ? { ...repo, error: reason } : repo,
        );
        this.publish(this.localPatch(local, new Set()));
      }
      throw error;
    } finally {
      if (reading && this.snapshot[reading]) this.publish({ [reading]: null });
      this.busy.delete(slice);
    }
  }

  private publish(patch: Partial<Snapshot>): SnapshotPatch | null {
    const out = patchFor(this.snapshot, patch);
    Object.assign(this.snapshot, patch);
    if (out) for (const listener of this.listeners) listener(out);
    return out;
  }

  private async local(): Promise<Partial<Snapshot>> {
    const full = this.fullScanDue || Date.now() - this.lastFullScan >= LOCAL_FULL_EVERY_MS;
    this.fullScanDue = false;
    if (full) this.lastFullScan = Date.now();
    const { roots, repos, excluded } = this.config;
    const local = await this.scanner.scan(roots, repos, excluded, full);
    this.watchClones();
    return { ...this.localPatch(local), localAt: new Date().toISOString() };
  }

  /** Watch the git folders of the clones as last read, while a page is open to show what changes. */
  private watchClones(): void {
    if (this.listeners.size > 0) this.watcher.sync(this.scanner.gitDirs());
  }

  /** Keep readable worktree data when Git cannot read its replacement. */
  private localPatch(local: LocalRepo[], targets?: Set<string>): Partial<Snapshot> {
    const before = new Map(this.snapshot.local.map((repo) => [repo.path, repo]));
    if (this.scanner.rootErrors.size > 0) {
      const present = new Set(local.map((repo) => repo.path));
      const unavailable = [...before.values()].flatMap((repo) => {
        if (present.has(repo.path) || this.config.excluded.includes(repo.path)) return [];
        for (const path of [repo.path, ...repo.worktrees.map((tree) => tree.path)]) {
          const root = dirname(path);
          const error = this.scanner.rootErrors.get(root);
          if (error && this.config.roots.includes(root) && !this.config.excluded.includes(path))
            return [{ ...repo, error }];
        }
        return [];
      });
      if (unavailable.length > 0) {
        local = [...local, ...unavailable].sort((a, b) => a.path.localeCompare(b.path));
      }
    }
    const localReads: Record<string, RepoRead> = {};
    const at = new Date().toISOString();
    const repos = local.map((repo) => {
      const old = before.get(repo.path);
      const last = this.snapshot.localReads?.[repo.path];
      const error = repo.error ?? repo.worktrees.find((tree) => tree.error)?.error;
      if (error) localReads[repo.path] = { at: last?.at ?? null, error };
      else if (!targets || targets.has(repo.path)) localReads[repo.path] = { at };
      else if (last) localReads[repo.path] = last;
      if (!old || !error) return repo;
      if (repo.error) {
        return {
          ...old,
          error: repo.error,
          worktrees: old.worktrees.map((tree) => ({ ...tree, error: repo.error })),
        };
      }
      const oldTrees = new Map(old.worktrees.map((tree) => [tree.path, tree]));
      return {
        ...repo,
        lastCommit: repo.worktrees.some((tree) => tree.isMain && tree.error) ? old.lastCommit : repo.lastCommit,
        worktrees: repo.worktrees.map((tree) => {
          const prior = oldTrees.get(tree.path);
          return prior && tree.error ? { ...prior, error: tree.error } : tree;
        }),
      };
    });
    return { local: repos, localReads };
  }

  private async remote(): Promise<Partial<Snapshot>> {
    const slugs = [...this.boardSlugs().values()];
    const [remote, inbox] = await Promise.all([this.readRepos(slugs, true), this.inbox(slugs)]);
    return this.withSeen({ ...remote, ...inbox });
  }

  private async readRepos(
    slugs: string[],
    poll: boolean,
    searchRefreshes?: ReadonlyMap<string, string>,
  ): Promise<Partial<Snapshot>> {
    const previous = this.snapshot.remote;
    const reads = this.snapshot.remoteReads ?? {};
    const result = await (poll ? fetchRepos(slugs, previous) : fetchRepos(slugs, previous, false)).then(
      (data) => ({ ...data, failure: null }),
      (error: unknown) => ({ viewer: "", repos: {} as Record<string, RemoteRepo>, failure: message(error) }),
    );
    const remote = poll && !result.failure ? {} : { ...previous };
    const remoteReads: Record<string, RepoRead> = poll && !result.failure ? {} : { ...reads };
    const still = this.boardSlugs();
    const at = new Date().toISOString();
    for (const slug of slugs) {
      const key = slug.toLowerCase();
      if (!still.has(key)) continue;
      const repo = result.repos[key];
      const error = result.failure ?? repo?.error ?? repo?.stale;
      const old = previous[key];
      const searchRefresh = searchRefreshes?.get(key) ?? reads[key]?.searchRefresh;
      const search = searchRefresh ? { searchRefresh } : {};
      if (error) {
        if (old && !old.error) remote[key] = { ...old, stale: error };
        else if (repo) remote[key] = repo;
        remoteReads[key] = { ...reads[key], at: reads[key]?.at ?? null, error, ...search };
      } else if (repo) {
        remote[key] = repo;
        remoteReads[key] = { at, ...search };
      }
    }
    if (poll) this.noteMovedDefaults(remote);
    return {
      remote,
      remoteReads,
      ...(!result.failure ? { viewer: result.viewer, ...(poll ? { remoteAt: at } : {}) } : {}),
      ...(poll || !result.failure ? { githubError: result.failure } : {}),
    };
  }

  /** The board repos eligible for issue alerts. */
  private issueAlertRepos(): string[] {
    const hidden = new Set(this.config.hidden);
    const shown = [...this.boardSlugs().keys()].filter((slug) => !hidden.has(slug));
    return this.withNewNames(shown).flatMap((slug) => (hidden.has(slug.toLowerCase()) ? [] : [slug.toLowerCase()]));
  }

  /** `slugs`, and the new names of those renamed or moved on GitHub, which is what its searches and alerts answer with. */
  private withNewNames(slugs: string[]): string[] {
    const known = new Set(slugs.map((slug) => slug.toLowerCase()));
    const renamed = slugs.flatMap((slug) => this.snapshot.remote[slug.toLowerCase()]?.slug ?? []);
    return [...slugs, ...renamed.filter((slug) => !known.has(slug.toLowerCase()))];
  }

  /** Refresh issue alerts on their own queue, keeping the previous read if GitHub is unavailable. */
  private async issueNotifications(): Promise<Partial<Snapshot>> {
    const repos = this.issueAlertRepos();
    let feed: IssueNotificationFeed | undefined = this.snapshot.issueNotifications;
    let issueNotificationsError: string | null = null;
    try {
      feed = { repos, items: await fetchIssueNotifications(repos) };
    } catch (error) {
      issueNotificationsError = message(error);
    }
    if (!feed) return { issueNotificationsError };
    // A settings change or local scan can remove repos while GitHub is being read.
    const visible = new Set(this.issueAlertRepos());
    return {
      issueNotifications: {
        repos: feed.repos.filter((slug) => visible.has(slug)),
        items: feed.items.filter((item) => visible.has(item.slug.toLowerCase())),
      },
      issueNotificationsError,
    };
  }

  /** The inbox read again. Never throws: when the search fails, the last inbox stays with the reason. */
  private async inbox(slugs: string[]): Promise<Partial<Snapshot>> {
    try {
      const { items, leftOut } = await fetchInbox(this.cache, this.withNewNames(slugs));
      return { inbox: items, inboxLeftOut: leftOut, inboxError: null };
    } catch (error) {
      return { inboxError: message(error) };
    }
  }

  /**
   * A patch with a new inbox also drops the seen marks of items no longer in it whose change is
   * older than SEEN_KEEP_MS, so marks do not pile up. Worked out from the marks as they are now, so
   * none made while GitHub was read is lost.
   */
  private withSeen(patch: Partial<Snapshot>): Partial<Snapshot> {
    if (!patch.inbox) return patch;
    const urls = new Set(patch.inbox.map((item) => item.url));
    const oldest = Date.now() - SEEN_KEEP_MS;
    const seen = Object.entries(this.snapshot.inboxSeen).filter(
      ([url, at]) => urls.has(url) || Date.parse(at) >= oldest,
    );
    return { ...patch, inboxSeen: Object.fromEntries(seen) };
  }

  /**
   * Mark inbox items as seen at the `updatedAt` the viewer saw, so a later change shows them as new
   * again. Items not in the inbox are ignored. Saved at once and sent to every open page.
   */
  markSeen(items: { url: string; updatedAt: string }[]): void {
    const known = new Set(this.snapshot.inbox.map((item) => item.url));
    const inboxSeen = { ...this.snapshot.inboxSeen };
    for (const { url, updatedAt } of items) {
      const before = inboxSeen[url];
      if (known.has(url) && (!before || Date.parse(before) < Date.parse(updatedAt))) inboxSeen[url] = updatedAt;
    }
    this.snapshot.inboxSeen = inboxSeen;
    this.cache.set("inboxSeen", inboxSeen);
    for (const listener of this.listeners) listener({ inboxSeen });
  }

  /**
   * Mark an item of the Next up queue done or snoozed, or bring it back with null. Marks go after
   * QUEUE_MARKS items, oldest first, so they do not pile up. Saved at once and sent to every open page.
   */
  markQueue(id: string, mark: QueueMark | null): void {
    const { [id]: _before, ...others } = this.snapshot.queueMarks ?? {};
    const marks = mark ? { ...others, [id]: mark } : others;
    const queueMarks = Object.fromEntries(Object.entries(marks).slice(-QUEUE_MARKS));
    this.snapshot.queueMarks = queueMarks;
    this.cache.set("queueMarks", queueMarks);
    for (const listener of this.listeners) listener({ queueMarks });
  }

  private async pins(): Promise<Partial<Snapshot>> {
    const forced = this.pinsForced;
    this.pinsForced = false;
    const now = Date.now();
    const ids = new Set(this.config.pins.map((pin) => pin.id));
    let read = false;
    const seen = this.seen;
    for (const id of this.pinReadAt.keys()) if (!ids.has(id)) this.pinReadAt.delete(id);
    const pins = await Promise.all(
      this.config.pins.map(async (pin): Promise<PinState> => {
        const previous = this.snapshot.pins.find((state) => state.pin.id === pin.id);
        const readAt = this.pinReadAt.get(pin.id);
        // a tick of slack, so a pin due at the next pins run is not pushed back a whole round
        const every = previous
          ? Math.max(pinInterval(previous.runs, now), seen ? 0 : HIDDEN_PINS_EVERY_MS)
          : PINS_EVERY_MS;
        if (!forced && previous && readAt !== undefined && now - readAt < every - TICK_MS) {
          return { ...previous, pin };
        }
        this.pinReadAt.set(pin.id, now);
        read = true;
        try {
          return { pin, runs: await this.ci.listRuns(pin.slug, pin.workflowId, pin.branch) };
        } catch (error) {
          return { pin, runs: previous?.runs ?? [], error: message(error) };
        }
      }),
    );
    // "updated ... ago" moves only when GitHub was asked; a run that skipped every idle pin read nothing
    return read || this.config.pins.length === 0 ? { pins, pinsAt: new Date().toISOString() } : { pins };
  }
}

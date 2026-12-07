/** Holds the current snapshot and keeps it fresh by polling while someone is watching. */

import type { Config, PinState, Snapshot } from "../shared/types.ts";
import type { CiProvider } from "./ci.ts";
import type { Cache } from "./config.ts";
import { saveConfig } from "./config.ts";
import { LocalScanner, type LocalScope } from "./git.ts";
import { fetchRepos } from "./github.ts";

const TICK_MS = 5_000;
/** Status of every known worktree; the clone layout is reused unless something shows it changed. */
const LOCAL_EVERY_MS = 30_000;
/** Read every clone from scratch, for layout changes that leave no cheap trace (see LocalScanner). */
const LOCAL_FULL_EVERY_MS = 300_000;
const REMOTE_EVERY_MS = 180_000;
const PINS_EVERY_MS = 20_000;

/** The independently refreshed parts of the snapshot. */
export type Slice = "local" | "remote" | "pins";
type Listener = (patch: Partial<Snapshot>) => void;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Log a refresh that failed in the background; an unhandled rejection would stop the server. */
function logFailure(what: string): (error: unknown) => void {
  return (error) => console.error(`Refreshing ${what} failed: ${message(error)}`);
}

export class Board {
  snapshot: Snapshot;
  config: Config;
  private readonly cache: Cache;
  private readonly ci: CiProvider;
  private readonly listeners = new Set<Listener>();
  private readonly busy = new Set<Slice>();
  private readonly lastRun: Record<Slice, number> = { local: 0, remote: 0, pins: 0 };
  private readonly queue: Record<Slice, Promise<void>> = {
    local: Promise.resolve(),
    remote: Promise.resolve(),
    pins: Promise.resolve(),
  };
  private timer: NodeJS.Timeout | null = null;
  /** A remote run is waiting for the local scan in progress to supply the repo list. */
  private remoteQueued = false;
  private readonly scanner = new LocalScanner();
  private lastFullScan = 0;
  /** The next local run reads every clone from scratch. */
  private fullScanDue = true;

  constructor(config: Config, cache: Cache, ci: CiProvider) {
    this.config = config;
    this.cache = cache;
    this.ci = ci;
    // Start from the last GitHub data seen, so the board is populated before the first fetch returns.
    const saved = cache.get<Partial<Snapshot>>("snapshot");
    this.snapshot = {
      viewer: saved?.viewer ?? null,
      local: [],
      remote: saved?.remote ?? {},
      pins: saved?.pins ?? [],
      githubError: null,
      localAt: null,
      remoteAt: saved?.remoteAt ?? null,
      pinsAt: saved?.pinsAt ?? null,
    };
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
      if (this.listeners.size === 0 && this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
    };
  }

  /** Replace the settings and persist them. The refresh that follows runs in the background. */
  setConfig(config: Config): void {
    this.config = config;
    saveConfig(config);
    this.refresh().catch(logFailure("the board"));
  }

  /**
   * Refresh every slice now, local state first because the GitHub repo list depends on it. Every
   * slice runs even when an earlier one fails; the first failure is thrown at the end.
   */
  async refresh(): Promise<void> {
    this.fullScanDue = true;
    const local = await Promise.allSettled([this.run("local")]);
    const rest = await Promise.allSettled([this.run("remote"), this.run("pins")]);
    const failed = [...local, ...rest].find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  }

  private tick(): void {
    const now = Date.now();
    const due = (slice: Slice, every: number) => !this.busy.has(slice) && now - this.lastRun[slice] >= every;
    // remote reads its repo list from the local scan, so it waits while a scan is running or a
    // remote run is already queued behind one
    const remoteDue = due("remote", REMOTE_EVERY_MS) && !this.busy.has("local") && !this.remoteQueued;
    if (due("local", LOCAL_EVERY_MS)) {
      if (remoteDue) this.remoteQueued = true;
      this.run("local")
        .catch(logFailure("local repos"))
        .then(() => {
          if (!remoteDue) return;
          this.remoteQueued = false;
          return this.run("remote");
        })
        .catch(logFailure("GitHub data"));
    } else if (remoteDue) this.run("remote").catch(logFailure("GitHub data"));
    if (due("pins", PINS_EVERY_MS)) this.run("pins").catch(logFailure("pinned workflows"));
  }

  /**
   * Refresh one slice, for example "local" after a commit. Calls for the same slice are
   * serialised, so a refresh always sees the latest config and the latest state on disk.
   */
  run(slice: Slice): Promise<void> {
    return this.enqueue(slice, () => this[slice](), true);
  }

  /**
   * Refresh only the clones that own the given worktree or clone paths, after a local action, as
   * far as `scope` says. It queues with the other local refreshes and leaves the polling schedule
   * and "updated ... ago" alone, because the rest of the board was not looked at.
   */
  refreshLocal(paths: string[], scope: LocalScope): Promise<void> {
    return this.enqueue("local", async () => ({ local: await this.scanner.refresh(paths, scope) }), false);
  }

  private enqueue(slice: Slice, produce: () => Promise<Partial<Snapshot>>, scheduled: boolean): Promise<void> {
    const next = this.queue[slice].then(() => this.runNow(slice, produce, scheduled));
    this.queue[slice] = next.catch(() => undefined);
    return next;
  }

  private async runNow(slice: Slice, produce: () => Promise<Partial<Snapshot>>, scheduled: boolean): Promise<void> {
    this.busy.add(slice);
    if (scheduled) this.lastRun[slice] = Date.now();
    try {
      const patch = await produce();
      const changed = (Object.keys(patch) as (keyof Snapshot)[]).some(
        (key) => !key.endsWith("At") && JSON.stringify(patch[key]) !== JSON.stringify(this.snapshot[key]),
      );
      Object.assign(this.snapshot, patch);
      if (slice !== "local") {
        const { viewer, remote, pins, remoteAt, pinsAt } = this.snapshot;
        this.cache.set("snapshot", { viewer, remote, pins, remoteAt, pinsAt });
      }
      // an unchanged slice still reports its new timestamp, so "updated ... ago" stays truthful
      const timestamp = `${slice}At` as const;
      const out = changed ? patch : timestamp in patch ? { [timestamp]: patch[timestamp] } : null;
      if (out) for (const listener of this.listeners) listener(out);
    } finally {
      this.busy.delete(slice);
    }
  }

  private async local(): Promise<Partial<Snapshot>> {
    const full = this.fullScanDue || Date.now() - this.lastFullScan >= LOCAL_FULL_EVERY_MS;
    this.fullScanDue = false;
    if (full) this.lastFullScan = Date.now();
    const { roots, repos, excluded } = this.config;
    const local = await this.scanner.scan(roots, repos, excluded, full);
    return { local, localAt: new Date().toISOString() };
  }

  private async remote(): Promise<Partial<Snapshot>> {
    const slugs = new Map<string, string>();
    for (const repo of this.snapshot.local) if (repo.slug) slugs.set(repo.slug.toLowerCase(), repo.slug);
    for (const slug of this.config.remoteOnly) slugs.set(slug.toLowerCase(), slug);
    try {
      const { viewer, repos } = await fetchRepos([...slugs.values()]);
      return { viewer, remote: repos, githubError: null, remoteAt: new Date().toISOString() };
    } catch (error) {
      return { githubError: message(error) }; // keep showing the last good data
    }
  }

  private async pins(): Promise<Partial<Snapshot>> {
    const pins = await Promise.all(
      this.config.pins.map(async (pin): Promise<PinState> => {
        try {
          return { pin, runs: await this.ci.listRuns(pin.slug, pin.workflowId, pin.branch) };
        } catch (error) {
          const previous = this.snapshot.pins.find((state) => state.pin.id === pin.id);
          return { pin, runs: previous?.runs ?? [], error: message(error) };
        }
      }),
    );
    return { pins, pinsAt: new Date().toISOString() };
  }
}

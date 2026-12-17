/**
 * Release runs (ADR 0021): the repos the user chose, released upstream first. The run waits for
 * green CI, pushes each planned tag (the push of ADR 0020, checks included), waits for the release
 * workflow and the registry, and tells the user which requirement to raise downstream; it never
 * edits a file. It lives here in the server, so it goes on with the page closed, and is saved
 * after every change so a restart carries on where it stopped.
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { buildRows, mainReadError } from "../shared/board.ts";
import {
  asksAtLeast,
  compareVersions,
  isDone,
  raiseRequirement,
  runRefusal,
  tagVersion,
} from "../shared/releaseRun.ts";
import { tagRefusal } from "../shared/releases.ts";
import type { ReleaseRepo, ReleaseRun, RunBump, RunPhase, RunRepo } from "../shared/types.ts";
import type { Board } from "./board.ts";
import type { CiProvider } from "./ci.ts";
import { writePrivate } from "./config.ts";
import { git } from "./git.ts";
import { fetchRepo, pushTag } from "./gitActions.ts";
import { type ActionHistory, newBatch } from "./history.ts";
import { publishedVersions, type VersionLookup } from "./registry.ts";
import { fileAt, findRequirement, newTagProblem, releaseTrain } from "./releases.ts";

/** How often the run looks at what it waits for; each wait has its own pace on top (see INTERVALS). */
const TICK_MS = 10_000;

/**
 * How long each kind of wait leaves between two reads (ADR 0021). Only the repos of the run are
 * read, and only while one of them waits for that thing: nothing is polled for a repo waiting for
 * the user, and the board's own GitHub poll is never started by the run.
 */
export const INTERVALS = {
  /** The workflow runs of a pushed tag (REST with an ETag, so an unchanged answer costs no quota). */
  workflow: 60_000,
  /** The registry, for a version. */
  registry: 30_000,
  /** A clone that GitHub shows a newer default branch for, fetched so the train sees it. */
  fetch: 60_000,
  /** GitHub's CI state of the repos waiting for CI, read when the board has not read it lately. */
  remote: 120_000,
};

/** How long a package the registry does not have yet is waited for before it counts as never published there. */
export const REGISTRY_GRACE_MS = 15 * 60_000;

/** A request about the run that cannot be done, with the HTTP status to answer. */
export class RunError extends Error {
  readonly status: 400 | 404 | 409;

  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.status = status;
  }
}

/** A repo the user chose for a run, with its tag. */
export interface RunPick {
  key: string;
  tag: string;
}

/** What the runner works with; tests replace the parts that reach outside. */
export interface RunnerOptions {
  board: Pick<
    Board,
    "snapshot" | "config" | "setReleaseRun" | "run" | "refreshLocal" | "refreshRemote" | "remoteReadOf"
  >;
  ci: Pick<CiProvider, "tagRuns">;
  history: ActionHistory;
  /** Where the run is saved; null keeps it in memory only. */
  file: string | null;
  versions?: VersionLookup;
  /** The release train as the page reads it. */
  train?: () => Promise<ReleaseRepo[]>;
  fetch?: (cwd: string) => Promise<void>;
  push?: (cwd: string, sha: string, tag: string) => Promise<void>;
  /** Why a tag cannot be pushed from a clone (ADR 0020), as newTagProblem says. */
  tagProblem?: typeof newTagProblem;
  /** The commit a tag points at on origin, or null when origin has no such tag. */
  remoteTag?: (cwd: string, tag: string) => Promise<string | null>;
  intervals?: Partial<typeof INTERVALS>;
  tickMs?: number;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const short = (sha: string | null) => (sha ? sha.slice(0, 7) : "no commit");
const names = (repos: { name: string }[]) => repos.map((repo) => repo.name).join(", ");
const REGISTRY = { python: "PyPI", npm: "npm" } as const;

/** The commit a tag points at on origin, or null when origin has no such tag. */
async function remoteTagSha(cwd: string, tag: string): Promise<string | null> {
  const out = await git(cwd, ["ls-remote", "--tags", "origin", `refs/tags/${tag}`], {
    timeout: 60_000,
  });
  const line = out.split("\n").find((entry) => entry.endsWith(`\trefs/tags/${tag}`));
  return line ? (line.split("\t")[0] ?? null) : null;
}

/** The train as one look at the run reads it, at most once, and the repos that want GitHub's CI state. */
interface TrainRead {
  read: () => Promise<ReleaseRepo[]>;
  forget: () => void;
  wantCi: Set<string>;
}

/** True for something read back from the run file that has the shape of a run. */
function isRun(value: unknown): value is ReleaseRun {
  const run = value as ReleaseRun | null;
  return (
    !!run &&
    typeof run.id === "string" &&
    ["running", "finished", "cancelled"].includes(run.state) &&
    Array.isArray(run.repos) &&
    run.repos.every((repo) => typeof repo?.key === "string" && typeof repo.phase === "string")
  );
}

/** The release run of this server: at most one at a time. */
export class ReleaseRunner {
  private run: ReleaseRun | null = null;
  private readonly options: RunnerOptions;
  private readonly intervals: typeof INTERVALS;
  private readonly versions: VersionLookup;
  private readonly readTrain: () => Promise<ReleaseRepo[]>;
  private readonly fetch: (cwd: string) => Promise<void>;
  private readonly push: (cwd: string, sha: string, tag: string) => Promise<void>;
  private readonly remoteTag: (cwd: string, tag: string) => Promise<string | null>;
  /** Fetches running, by clone, so two never run in the same clone at once. */
  private readonly fetching = new Map<string, Promise<void>>();
  /** The train last read from the board, and the board data it was read from. */
  private trainCache: { from: unknown[]; train: ReleaseRepo[] } | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** Work on the run, one piece at a time, so a tick and a request never interleave. */
  private queue: Promise<unknown> = Promise.resolve();
  /** When each wait (by repo key and kind) last read what it waits for. */
  private readonly lastRead = new Map<string, number>();
  private lastRemote = 0;
  private saved = "";

  constructor(options: RunnerOptions) {
    this.options = options;
    this.intervals = { ...INTERVALS, ...options.intervals };
    this.versions = options.versions ?? publishedVersions;
    this.readTrain = options.train ?? (() => this.boardTrain());
    this.fetch = options.fetch ?? fetchRepo;
    this.push = options.push ?? pushTag;
    this.remoteTag = options.remoteTag ?? remoteTagSha;
  }

  /** The run as it stands, or null when there is none. */
  get current(): ReleaseRun | null {
    return this.run;
  }

  /**
   * Read the run saved by an earlier start and carry on with it. A tag push that was running when
   * redpaw stopped is never pushed again on its own: origin decides whether it went through.
   */
  async load(): Promise<void> {
    const file = this.options.file;
    if (!file || !existsSync(file)) return;
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      console.error(`Could not read the release run in ${file}: ${message(error)}`);
      return;
    }
    if (!isRun(value)) {
      console.error(`${file} does not hold a release run; it is ignored`);
      return;
    }
    this.run = value;
    await this.serial(async () => {
      for (const repo of value.repos.filter((candidate) => candidate.pushing)) await this.settlePush(repo);
      this.publish();
    });
    if (value.state === "running") this.startTimer();
  }

  /** Stop looking at the run, for the end of the process or a test. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Start a run of the chosen repos with their tags (ADR 0021), upstream first. Refused while
   * another run is active, and for a repo not on the train as the page reads it, in a dependency
   * cycle, not on GitHub, or with a tag that is empty or has spaces.
   */
  start(picks: RunPick[], device: string | null = null): Promise<ReleaseRun> {
    return this.serial(async () => {
      if (this.run?.state === "running") throw new RunError(409, "A release run is already going; cancel it first");
      if (picks.length === 0) throw new RunError(400, "Choose at least one repo");
      const train = await this.readTrain();
      const tags = new Map(picks.map((pick) => [pick.key, pick.tag.trim()]));
      for (const key of tags.keys()) {
        const release = train.find((candidate) => candidate.key === key);
        if (!release) throw new RunError(400, `${key} is not on the release train`);
        const refusal = runRefusal(release);
        if (refusal) throw new RunError(400, `${release.name}: ${refusal}`);
        const tag = tags.get(key) ?? "";
        if (!tag || /\s/.test(tag)) throw new RunError(400, `${release.name}: give a tag without spaces`);
      }
      const rows = buildRows(this.options.board.snapshot as Parameters<typeof buildRows>[0]);
      const now = new Date().toISOString();
      const chosen = train.filter((release) => tags.has(release.key));
      const repos = chosen.map((release): RunRepo => {
        const clone = rows.find((row) => row.key === release.key)?.local?.path;
        if (!clone) throw new RunError(400, `${release.name} has no clone on the board`);
        const links = release.needs.filter((link) => !link.optional && tags.has(link.key));
        const bumps = links.map((link): RunBump => {
          const upstream = train.find((candidate) => candidate.key === link.key);
          const ecosystem = upstream?.packages.find((pkg) => pkg.name === link.name)?.ecosystem ?? "python";
          return {
            upstream: link.key,
            upstreamName: upstream?.name ?? link.key,
            ecosystem,
            package: link.name,
            file: ecosystem === "python" ? "pyproject.toml" : "package.json",
            version: null,
            current: null,
            suggested: null,
            line: null,
            state: "waiting",
          };
        });
        const lockFiles = [
          ...new Set(bumps.map((bump) => (bump.ecosystem === "python" ? "uv.lock" : "package-lock.json"))),
        ].filter((file) => existsSync(path.join(clone, file)));
        return {
          key: release.key,
          name: release.name,
          slug: release.slug as string,
          path: clone,
          defaultBranch: release.defaultBranch,
          mode: release.mode,
          packages: release.packages,
          tag: tags.get(release.key) ?? release.nextTag,
          upstream: links.map((link) => link.key),
          bumps,
          lockFiles,
          staticVersion: release.packages.some((pkg) => pkg.version !== null),
          phase: "waiting",
          since: now,
          problem: null,
          note: null,
          pushing: false,
          sha: null,
          version: null,
          runUrl: null,
        };
      });
      const batch = newBatch("Release run");
      const run: ReleaseRun = { id: batch.id, batch, startedAt: now, endedAt: null, state: "running", repos };
      await this.options.history.record(
        { type: "git.release-run", summary: `Started a release run of ${names(repos)}`, batch, device },
        async () => undefined,
      );
      this.run = run;
      this.lastRead.clear();
      await this.advance();
      this.startTimer();
      return run;
    });
  }

  /** Look at everything the run waits for and move on where it can. */
  tick(): Promise<void> {
    return this.serial(() => this.advance());
  }

  /** Fetch a repo's clone, then look again: "Check again" on a bump. */
  async check(key: string): Promise<void> {
    const repo = this.repoOf(key);
    const clone = this.options.board.snapshot.local.find((clone) => clone.path === repo.path);
    const error = clone && mainReadError(clone);
    if (error) throw new RunError(409, error);
    await this.options.history.record(
      { type: "git.fetch", summary: `Fetched ${repo.name}`, repo: repo.slug, path: repo.path, batch: this.run?.batch },
      () => this.fetchClone(repo.path),
    );
    await this.options.board.refreshLocal([repo.path], "clone").catch(() => undefined);
    await this.tick();
  }

  /** Leave out the bump of `key` on `upstream`: it does not need the new version. */
  skip(key: string, upstream: string): Promise<void> {
    return this.change(key, (repo) => {
      const bump = repo.bumps.find((candidate) => candidate.upstream === upstream);
      if (!bump || bump.state === "done" || bump.state === "skipped") {
        throw new RunError(409, "That requirement has no bump to skip");
      }
      bump.state = "skipped";
    });
  }

  /** The user made the release of a repo released by hand: go on to the registry. */
  released(key: string): Promise<void> {
    return this.change(key, (repo) => {
      if (repo.phase !== "workflow" || repo.mode !== "manual")
        throw new RunError(409, `${repo.name} is not waiting for a release by hand`);
      this.enter(repo, "registry");
    });
  }

  /** Run the step that failed again, from the start, checks included. */
  /**
   * Run the step that failed again, from the start, checks included. A tag push whose outcome is
   * not known is never pushed again: origin is asked once more whether it went through.
   */
  retry(key: string): Promise<void> {
    return this.serial(async () => {
      const repo = this.repoOf(key);
      if (!repo.problem) throw new RunError(409, `${repo.name} has nothing to retry`);
      const unknown = repo.problem.kind === "unknown" && repo.sha !== null;
      repo.problem = null;
      for (const kind of ["workflow", "registry", "fetch"]) this.lastRead.delete(`${key}:${kind}`);
      if (unknown) await this.settlePush(repo);
      await this.advance();
    });
  }

  /** Change the planned tag of a repo whose tag is not pushed yet. */
  setTag(key: string, tag: string): Promise<void> {
    return this.change(key, (repo) => {
      const name = tag.trim();
      if (!name || /\s/.test(name)) throw new RunError(400, "Give a tag without spaces");
      if (repo.sha || repo.pushing || !["waiting", "bump", "ready", "tag"].includes(repo.phase)) {
        throw new RunError(409, `${repo.name}'s tag is already pushed`);
      }
      repo.tag = name;
    });
  }

  /** Stop the run: no step starts after this, and nothing is undone. */
  cancel(device: string | null = null): Promise<void> {
    return this.serial(async () => {
      const run = this.active();
      run.state = "cancelled";
      run.endedAt = new Date().toISOString();
      this.stop();
      await this.options.history.record(
        {
          type: "git.release-run",
          summary: `Cancelled the release run of ${names(run.repos)}`,
          batch: run.batch,
          device,
        },
        async () => undefined,
      );
      this.publish();
    });
  }

  /** Put away a run that has ended. */
  dismiss(): Promise<void> {
    return this.serial(async () => {
      if (!this.run) return;
      if (this.run.state === "running") throw new RunError(409, "The run is still going; cancel it first");
      this.run = null;
      this.publish();
    });
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private startTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch((error) => console.error(`The release run could not move on: ${message(error)}`));
    }, this.options.tickMs ?? TICK_MS);
    this.timer.unref();
  }

  /** Fetch a clone, joining a fetch of it already running instead of starting a second one. */
  private fetchClone(cwd: string): Promise<void> {
    const clone = this.options.board.snapshot.local.find((clone) => clone.path === cwd);
    const error = clone && mainReadError(clone);
    if (error) return Promise.reject(new RunError(409, error));
    let running = this.fetching.get(cwd);
    if (!running) {
      running = this.fetch(cwd).finally(() => this.fetching.delete(cwd));
      this.fetching.set(cwd, running);
    }
    return running;
  }

  /**
   * The release train from the board, read again only when something it depends on changed: the
   * board's clones, GitHub data or hidden repos (each is replaced, never changed in place), or the
   * default branch of a repo of the run on disk, which a push from a terminal moves without the
   * board knowing. After a restart with no page open the board has not scanned the clones yet, so
   * that scan (local only) comes first.
   */
  private async boardTrain(): Promise<ReleaseRepo[]> {
    const board = this.options.board;
    if (!board.snapshot.localAt) await board.run("local");
    const heads = await Promise.all(
      (this.run?.repos ?? [])
        .filter((repo) => !isDone(repo.phase))
        .map((repo) =>
          git(repo.path, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${repo.defaultBranch ?? "HEAD"}`]).catch(
            () => "",
          ),
        ),
    );
    const from = [board.snapshot.local, board.snapshot.remote, board.config.hidden, heads.join(" ")];
    const cached = this.trainCache;
    if (cached?.from.every((part, index) => part === from[index])) return cached.train;
    const train = await releaseTrain(board.snapshot, board.config.hidden);
    this.trainCache = { from, train };
    return train;
  }

  private active(): ReleaseRun {
    if (this.run?.state !== "running") throw new RunError(409, "No release run is going");
    return this.run;
  }

  private repoOf(key: string): RunRepo {
    const repo = this.active().repos.find((candidate) => candidate.key === key);
    if (!repo) throw new RunError(404, `${key} is not in the release run`);
    return repo;
  }

  /** Change one repo of the active run, then look at what can move. */
  private change(key: string, edit: (repo: RunRepo) => void): Promise<void> {
    return this.serial(async () => {
      edit(this.repoOf(key));
      await this.advance();
    });
  }

  /** Save the run and send it to the pages, when it changed. */
  private publish(): void {
    const text = JSON.stringify(this.run);
    if (text === this.saved) return;
    this.saved = text;
    const file = this.options.file;
    if (file) {
      try {
        if (this.run) writePrivate(file, text);
        else rmSync(file, { force: true });
      } catch (error) {
        console.error(`Could not save the release run in ${file}: ${message(error)}`);
      }
    }
    this.options.board.setReleaseRun(this.run ? (JSON.parse(text) as ReleaseRun) : null);
  }

  private enter(repo: RunRepo, phase: RunPhase): void {
    repo.phase = phase;
    repo.since = new Date().toISOString();
    repo.note = null;
  }

  private fail(repo: RunRepo, text: string, kind: "failed" | "unknown" = "failed"): void {
    repo.problem = { kind, message: text };
    repo.note = null;
  }

  /** True when the wait `kind` of a repo may read again now; it then counts as read. */
  private due(repo: RunRepo, kind: keyof typeof INTERVALS): boolean {
    const id = `${repo.key}:${kind}`;
    const last = this.lastRead.get(id);
    if (last !== undefined && Date.now() - last < this.intervals[kind]) return false;
    this.lastRead.set(id, Date.now());
    return true;
  }

  /** Every repo moves on as far as it can, upstream first; the run finishes once all are done. */
  private async advance(): Promise<void> {
    const run = this.run;
    if (run?.state !== "running") return;
    let train: ReleaseRepo[] | null = null;
    const trainOf: TrainRead = {
      read: async () => {
        train ??= await this.readTrain();
        return train;
      },
      forget: () => {
        train = null;
      },
      wantCi: new Set(),
    };
    for (const repo of run.repos) {
      // a repo can pass through several phases at once, as when nothing waits in between
      for (let steps = 0; steps < 8 && !repo.problem && !isDone(repo.phase); steps++) {
        if (!(await this.step(run, repo, trainOf))) break;
      }
      this.publish();
    }
    this.refreshCi([...trainOf.wantCi]);
    if (run.repos.every((repo) => isDone(repo.phase))) {
      run.state = "finished";
      run.endedAt = new Date().toISOString();
      this.stop();
      await this.options.history.record(
        { type: "git.release-run", summary: `Finished the release run of ${names(run.repos)}`, batch: run.batch },
        async () => undefined,
      );
    }
    this.publish();
  }

  /** Move one repo on by one phase when it can; true when it did. */
  private async step(run: ReleaseRun, repo: RunRepo, train: TrainRead): Promise<boolean> {
    switch (repo.phase) {
      case "waiting":
        return this.waitForUpstream(run, repo);
      case "bump":
        return this.checkBumps(repo, await train.read());
      case "ready":
        return this.waitForCi(repo, await train.read(), train.wantCi);
      case "tag":
        return this.pushTag(run, repo, await train.read(), train.forget);
      case "workflow":
        return this.waitForWorkflow(repo);
      case "registry":
        return this.waitForRegistry(repo);
      default:
        return false;
    }
  }

  private waitForUpstream(run: ReleaseRun, repo: RunRepo): boolean {
    const upstream = run.repos.filter((other) => repo.upstream.includes(other.key));
    if (upstream.every((other) => isDone(other.phase))) {
      for (const bump of repo.bumps) {
        bump.version = upstream.find((other) => other.key === bump.upstream)?.version ?? null;
        // an upstream with no version to ask for (never tagged) leaves nothing to raise
        bump.state = bump.version ? "todo" : "skipped";
      }
      this.enter(repo, repo.bumps.some((bump) => bump.state === "todo") ? "bump" : "ready");
      return true;
    }
    const stuck = upstream.filter((other) => other.problem);
    repo.note = stuck.length
      ? `Waits for ${names(stuck)}, which ${stuck.length === 1 ? "needs" : "need"} you`
      : `Waits for ${names(upstream.filter((other) => !isDone(other.phase)))}`;
    return false;
  }

  /** Read each requirement to raise from origin's default branch; done once it asks for the new version. */
  private async checkBumps(repo: RunRepo, train: ReleaseRepo[]): Promise<boolean> {
    // a push made from elsewhere shows in the board's GitHub data first; only then is the clone fetched
    const release = train.find((candidate) => candidate.key === repo.key);
    if (release) this.fetchIfBehind(repo, release);
    // never the clone's own HEAD: a commit that is not pushed does not count
    const ref = `refs/remotes/origin/${repo.defaultBranch ?? "HEAD"}`;
    const files = [...new Set(repo.bumps.map((bump) => bump.file))];
    const texts = new Map(
      await Promise.all(
        files.map(
          async (file) =>
            [
              file,
              {
                origin: await fileAt(repo.path, ref, file),
                own: await readFile(path.join(repo.path, file), "utf8").catch(() => null),
              },
            ] as const,
        ),
      ),
    );
    for (const bump of repo.bumps.filter((candidate) => candidate.state === "todo")) {
      const { origin = null, own = null } = texts.get(bump.file) ?? {};
      const found = origin ? findRequirement(origin, bump.ecosystem, bump.package) : null;
      const version = bump.version ?? "";
      bump.current = found?.current ?? null;
      bump.suggested = found ? raiseRequirement(found.current, bump.ecosystem, version) : null;
      // the clone's own copy may be edited already
      const mine = own ? findRequirement(own, bump.ecosystem, bump.package) : null;
      bump.line = mine?.line ?? null;
      if (found && asksAtLeast(found.spec, bump.ecosystem, version)) bump.state = "done";
    }
    if (repo.bumps.every((bump) => bump.state === "done" || bump.state === "skipped")) {
      this.enter(repo, "ready");
      return true;
    }
    const unread = files.filter((file) => !texts.get(file)?.origin);
    repo.note = unread.length
      ? `Could not read ${unread.join(", ")} from origin/${repo.defaultBranch ?? "HEAD"}; fetch the clone with Check again`
      : null;
    return false;
  }

  /** Wait for the train to call the repo ready: green CI on GitHub's commit of the default branch. */
  private waitForCi(repo: RunRepo, train: ReleaseRepo[], wantCi: Set<string>): boolean {
    const release = train.find((candidate) => candidate.key === repo.key);
    if (!release) {
      this.fail(repo, `${repo.name} is no longer on the release train (hidden, or its manifest changed)`);
      return false;
    }
    switch (release.state) {
      case "ready":
        this.enter(repo, "tag");
        return true;
      case "released":
        repo.version = release.tag ? tagVersion(release.tag) : null;
        this.enter(repo, "nothing");
        repo.note = release.tag ? `Nothing since ${release.tag}` : "Nothing to release";
        return true;
      case "failing":
        this.fail(repo, `CI is failing on ${short(release.sha)}`);
        return false;
      case "blocked": {
        // an upstream outside the run holds it back; no read of GitHub changes that
        const waiting = release.needs.filter(
          (link) => !link.optional && (train.find((other) => other.key === link.key)?.commitCount ?? 0) > 0,
        );
        repo.note = `Blocked by ${waiting.map((link) => link.name).join(", ") || "an upstream repo"}, with commits since its tag`;
        return false;
      }
      case "pending":
        repo.note = `CI is running on ${short(release.sha)}`;
        break;
      default:
        repo.note = release.checksNote ?? release.error ?? "Its CI is not known yet";
    }
    this.fetchIfBehind(repo, release);
    wantCi.add(repo.slug);
    return false;
  }

  /** Fetch a clone, at most every INTERVALS.fetch, when GitHub shows a default branch it does not have. */
  private fetchIfBehind(repo: RunRepo, release: ReleaseRepo): void {
    const github = this.options.board.snapshot.remote[repo.slug.toLowerCase()]?.defaultBranchSha ?? null;
    if (!github || !release.sha || github === release.sha || !this.due(repo, "fetch")) return;
    this.fetchClone(repo.path)
      .then(() => this.options.board.refreshLocal([repo.path], "clone"))
      .catch(() => undefined);
  }

  /**
   * Read GitHub's CI state of the repos waiting for it, in one small query, unless the board (its
   * own poll while a page is open, or a read of these repos after a write or fetch) or the run read
   * them within INTERVALS.remote.
   */
  private refreshCi(slugs: string[]): void {
    if (slugs.length === 0) return;
    const board = this.options.board;
    const seen = Math.max(board.remoteReadOf(slugs), this.lastRemote);
    if (Date.now() - seen < this.intervals.remote) return;
    this.lastRemote = Date.now();
    board.refreshRemote(slugs).catch(() => undefined);
  }

  /** Push the planned tag, with every check of ADR 0020 run again first. */
  private async pushTag(run: ReleaseRun, repo: RunRepo, train: ReleaseRepo[], forget: () => void): Promise<boolean> {
    const release = train.find((candidate) => candidate.key === repo.key);
    if (!release) {
      this.fail(repo, `${repo.name} is no longer on the release train (hidden, or its manifest changed)`);
      return false;
    }
    if (release.state !== "ready") {
      this.enter(repo, "ready");
      return true;
    }
    const refusal = tagRefusal(release, repo.tag);
    if (refusal) {
      this.fail(repo, refusal);
      return false;
    }
    let problem: Awaited<ReturnType<typeof newTagProblem>>;
    try {
      problem = await (this.options.tagProblem ?? newTagProblem)(repo.path, repo.tag);
    } catch (error) {
      repo.note = `Could not ask origin about ${repo.tag}: ${message(error)}`;
      return false;
    }
    if (problem) {
      this.fail(repo, problem.error);
      return false;
    }
    const sha = release.sha as string;
    repo.pushing = true;
    repo.sha = sha;
    this.publish();
    try {
      await this.options.history.record(
        {
          type: "git.tag",
          summary: `Pushed tag ${repo.tag}`,
          repo: repo.slug,
          path: repo.path,
          target: repo.tag,
          batch: run.batch,
        },
        () => this.push(repo.path, sha, repo.tag),
      );
    } catch (error) {
      repo.pushing = false;
      // a push can fail after origin took the tag (a timeout, a dropped connection): origin decides
      const landed = await this.remoteTag(repo.path, repo.tag).catch(() => undefined);
      if (landed === undefined) {
        this.fail(
          repo,
          `The push of ${repo.tag} ended with "${message(error)}", and origin could not be asked whether it went through; retry to ask again`,
          "unknown",
        );
        return false;
      }
      if (landed !== sha) {
        repo.sha = null;
        this.fail(
          repo,
          `The tag push failed: ${message(error)}${landed ? ` (origin has ${repo.tag} at ${short(landed)})` : ""}`,
        );
        return false;
      }
    }
    repo.pushing = false;
    forget();
    // bring the tag down, so the train counts the repo released and downstream is no longer blocked
    await this.fetchClone(repo.path).catch(() => undefined);
    await this.options.board.refreshLocal([repo.path], "clone").catch(() => undefined);
    this.enter(repo, "workflow");
    return true;
  }

  /**
   * Settle a tag push whose outcome is not known (redpaw stopped during it, or origin could not be
   * asked after an error): the tag on origin at the commit means it went through; no tag means it
   * waits for Retry; the tag at another commit is for the user to sort out.
   */
  private async settlePush(repo: RunRepo): Promise<void> {
    repo.pushing = false;
    let sha: string | null;
    try {
      sha = await this.remoteTag(repo.path, repo.tag);
    } catch (error) {
      this.fail(
        repo,
        `redpaw stopped while pushing ${repo.tag}, and origin could not be asked: ${message(error)}`,
        "unknown",
      );
      return;
    }
    if (sha && sha === repo.sha) {
      this.enter(repo, "workflow");
    } else if (!sha) {
      repo.sha = null;
      this.fail(repo, `redpaw stopped while pushing ${repo.tag}, and origin does not have it; retry to push it`);
    } else {
      const planned = repo.sha;
      // the planned tag is taken: the user deletes it on origin or changes the tag, then retries
      repo.sha = null;
      this.fail(
        repo,
        `origin has ${repo.tag} at ${short(sha)}, not ${short(planned)}; delete it on origin or change the tag, then retry`,
      );
    }
  }

  /** Wait for the runs the tag started to succeed; a repo released by hand waits for the user. */
  private async waitForWorkflow(repo: RunRepo): Promise<boolean> {
    if (repo.mode === "manual") {
      repo.note = `Make the release of ${repo.tag} on GitHub, then say it is released`;
      return false;
    }
    if (!this.due(repo, "workflow")) return false;
    let runs: Awaited<ReturnType<CiProvider["tagRuns"]>>;
    try {
      // only runs at the pushed commit: an earlier tag of the same name, since deleted, has its own
      const pushed = repo.sha;
      runs = (await this.options.ci.tagRuns(repo.slug, repo.tag)).filter(
        (candidate) => !pushed || (candidate.sha !== "" && pushed.startsWith(candidate.sha)),
      );
    } catch (error) {
      repo.note = `Could not read the workflow runs: ${message(error)}`;
      return false;
    }
    if (runs.length === 0) {
      repo.note = `No workflow run for ${repo.tag} yet`;
      return false;
    }
    repo.runUrl = runs[0]?.url ?? null;
    const open = runs.filter((candidate) => candidate.status !== "completed");
    if (open.length > 0) {
      repo.note = `${open.length === 1 ? "A workflow run is" : `${open.length} workflow runs are`} going`;
      return false;
    }
    const failed = runs.find((candidate) => !["success", "skipped", "neutral"].includes(candidate.conclusion ?? ""));
    if (failed) {
      repo.runUrl = failed.url;
      this.fail(repo, `The workflow run "${failed.title}" ended ${failed.conclusion ?? "without a conclusion"}`);
      return false;
    }
    this.enter(repo, "registry");
    return true;
  }

  /** Wait until every package of the repo has the tag's version on its registry. */
  private async waitForRegistry(repo: RunRepo): Promise<boolean> {
    if (!this.due(repo, "registry")) return false;
    const version = tagVersion(repo.tag);
    const missing: string[] = [];
    const never: string[] = [];
    for (const pkg of repo.packages) {
      let versions: string[] | null;
      try {
        versions = await this.versions(pkg.ecosystem, pkg.name);
      } catch (error) {
        repo.note = `Could not read ${REGISTRY[pkg.ecosystem]}: ${message(error)}`;
        return false;
      }
      if (versions === null) {
        // a first release takes a moment to show; only after the grace does it count as never published there
        if (Date.now() - Date.parse(repo.since) < REGISTRY_GRACE_MS) {
          missing.push(`${pkg.name} on ${REGISTRY[pkg.ecosystem]}, which does not have it yet`);
        } else never.push(`${pkg.name} (${REGISTRY[pkg.ecosystem]})`);
      } else if (!versions.some((candidate) => compareVersions(candidate, version) === 0)) {
        missing.push(`${pkg.name} ${version} on ${REGISTRY[pkg.ecosystem]}`);
      }
    }
    if (missing.length > 0) {
      repo.note = `Waiting for ${missing.join(", ")}`;
      return false;
    }
    repo.version = version;
    this.enter(repo, "done");
    if (never.length > 0) {
      repo.note = `${never.join(", ")} not there after ${REGISTRY_GRACE_MS / 60_000} minutes, so the workflow counts as the release`;
    }
    return true;
  }
}

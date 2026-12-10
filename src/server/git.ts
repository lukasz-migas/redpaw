/** Read-only inspection of local clones through the installed git binary. Writes are in gitActions.ts. */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { IdleDefaultBranch, LocalRepo, RootStatus, WorktreeState } from "../shared/types.ts";
import { commandText, noteCommand } from "./history.ts";

const MAX_GIT_PROCESSES = 8;
const GIT_TIMEOUT_MS = 15_000;

let running = 0;
const waiting: (() => void)[] = [];

/**
 * Run git in a directory and return stdout. At most MAX_GIT_PROCESSES run at once.
 * `timeout` (milliseconds) and `env` (added to the server's environment) are for the slower
 * commands that talk to a remote. `okCodes` lists exit codes that still count as success, such
 * as 1 from `git diff --no-index` when the files differ.
 */
export async function git(
  cwd: string,
  args: string[],
  options: { timeout?: number; env?: Record<string, string>; okCodes?: number[] } = {},
): Promise<string> {
  return limited(
    () =>
      new Promise<string>((resolve, reject) => {
        // --no-optional-locks keeps background polling from blocking the user's own git commands
        const fullArgs = ["--no-optional-locks", ...args];
        const done = noteCommand(() => commandText("git", fullArgs));
        execFile(
          "git",
          fullArgs,
          {
            cwd,
            timeout: options.timeout ?? GIT_TIMEOUT_MS,
            maxBuffer: 16 * 1024 * 1024,
            env: options.env ? { ...process.env, ...options.env } : process.env,
          },
          (error, stdout, stderr) => {
            const ok = !error || (typeof error.code === "number" && options.okCodes?.includes(error.code));
            done(Boolean(ok));
            if (!ok) reject(new Error(stderr.trim() || error.message));
            else resolve(stdout);
          },
        );
      }),
  );
}

/** Run git and return stdout as bytes, for file contents that may not be text. Fails above `maxBytes`. */
export async function gitBytes(cwd: string, args: string[], maxBytes: number): Promise<Buffer> {
  return limited(
    () =>
      new Promise<Buffer>((resolve, reject) => {
        execFile(
          "git",
          ["--no-optional-locks", ...args],
          { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: maxBytes, encoding: "buffer" },
          (error, stdout, stderr) => {
            if (error) reject(new Error(stderr.toString().trim() || error.message));
            else resolve(stdout);
          },
        );
      }),
  );
}

/** Run a git process once fewer than MAX_GIT_PROCESSES are running. */
async function limited<T>(run: () => Promise<T>): Promise<T> {
  if (running >= MAX_GIT_PROCESSES) await new Promise<void>((resolve) => waiting.push(resolve));
  running += 1;
  try {
    return await run();
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}

/** Extract "owner/name" from a github.com remote URL, or null for anything else. */
export function parseSlug(url: string | null): string | null {
  if (!url) return null;
  const match = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

export interface WorktreeEntry {
  path: string;
  bare: boolean;
  prunable: boolean;
  /** The branch checked out, or null when HEAD is detached or the entry is bare. */
  branch: string | null;
}

/** Parse `git worktree list --porcelain`. The main worktree is always first. */
export function parseWorktreeList(output: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  for (const block of output.split(/\n\n+/)) {
    let entry: WorktreeEntry | null = null;
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) {
        entry = { path: line.slice("worktree ".length), bare: false, prunable: false, branch: null };
      } else if (entry && line === "bare") entry.bare = true;
      else if (entry && line.startsWith("branch refs/heads/")) entry.branch = line.slice("branch refs/heads/".length);
      else if (entry && line.startsWith("prunable")) entry.prunable = true;
    }
    if (entry) entries.push(entry);
  }
  return entries;
}

export type ParsedStatus = Pick<
  WorktreeState,
  "branch" | "head" | "upstream" | "ahead" | "behind" | "changed" | "untracked" | "conflicted"
>;

/** Parse `git status --porcelain=v2 --branch`. */
export function parseStatus(output: string): ParsedStatus {
  const status: ParsedStatus = {
    branch: null,
    head: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    changed: 0,
    untracked: 0,
    conflicted: 0,
  };
  let hasAheadBehind = false;
  for (const line of output.split("\n")) {
    if (line.startsWith("# branch.oid ")) {
      const oid = line.slice("# branch.oid ".length);
      status.head = oid === "(initial)" ? null : oid.slice(0, 7);
    } else if (line.startsWith("# branch.head ")) {
      const head = line.slice("# branch.head ".length);
      status.branch = head === "(detached)" ? null : head;
    } else if (line.startsWith("# branch.upstream ")) {
      status.upstream = line.slice("# branch.upstream ".length);
    } else if (line.startsWith("# branch.ab ")) {
      const match = /\+(\d+) -(\d+)/.exec(line);
      if (match) {
        status.ahead = Number(match[1]);
        status.behind = Number(match[2]);
        hasAheadBehind = true;
      }
    } else if (line.startsWith("1 ") || line.startsWith("2 ")) status.changed += 1;
    else if (line.startsWith("u ")) status.conflicted += 1;
    else if (line.startsWith("? ")) status.untracked += 1;
  }
  // an upstream without ahead/behind counts has been deleted on the remote
  if (!hasAheadBehind) status.upstream = null;
  return status;
}

/** Names tried for the default branch when origin/HEAD does not name one. */
const FALLBACK_DEFAULTS = ["main", "master"];

/** The branch origin/HEAD names, or null when it is not set. */
async function readOriginHead(mainPath: string): Promise<string | null> {
  const head = (await git(mainPath, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]).catch(() => ""))
    .trim()
    .replace(/^origin\//, "");
  return head || null;
}

/**
 * Parse `for-each-ref` lines of full ref name, commit id, upstream ref, its short name and track,
 * NUL-separated, into the first of `names` listed as a local branch. A gone upstream counts as
 * none. The upstream's commit id is known when its ref is listed too.
 */
function parseIdleDefault(output: string, names: string[]): IdleDefaultBranch | undefined {
  const rows = new Map(
    output
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [ref = "", oid = "", upstreamRef = "", upstream = "", track = ""] = line.split("\0");
        return [ref, { oid, upstreamRef, upstream, track }] as const;
      }),
  );
  for (const name of names) {
    const row = rows.get(`refs/heads/${name}`);
    if (!row) continue;
    const counts = track(row.track);
    const tracked = counts !== null && row.upstream !== "";
    return {
      name,
      head: row.oid.slice(0, 7),
      upstream: tracked ? row.upstream : null,
      upstreamOid: tracked ? (rows.get(row.upstreamRef)?.oid ?? null) : null,
      ahead: counts?.ahead ?? 0,
      behind: counts?.behind ?? 0,
    };
  }
  return undefined;
}

/** Ahead and behind counts from `%(upstream:track)`, such as "[ahead 1, behind 2]"; null when "[gone]". */
function track(text: string): { ahead: number; behind: number } | null {
  if (text === "[gone]") return null;
  return {
    ahead: Number(/ahead (\d+)/.exec(text)?.[1] ?? 0),
    behind: Number(/behind (\d+)/.exec(text)?.[1] ?? 0),
  };
}

/** The branch a detached worktree is rebasing or bisecting, which git still counts as checked out. */
async function busyBranch(dir: string): Promise<string | null> {
  const gitDir = await gitDirOf(dir);
  if (!gitDir) return null;
  for (const file of ["rebase-merge/head-name", "rebase-apply/head-name", "BISECT_START"]) {
    const text = (await readFile(path.join(gitDir, file), "utf8").catch(() => "")).trim();
    if (text) return text.replace(/^refs\/heads\//, "");
  }
  return null;
}

/**
 * The default branch of a clone when no worktree has it checked out, as git counts it: on a
 * worktree's HEAD, being rebased or bisected in a detached one, or on a worktree whose folder is
 * gone (`held`). `originHead` is the branch origin/HEAD names; without it, main or master. Nothing
 * for a clone without a remote, or while a worktree could not be read.
 */
async function readIdleDefault(
  mainPath: string,
  originHead: string | null,
  hasRemote: boolean,
  worktrees: WorktreeState[],
  held: string[],
): Promise<IdleDefaultBranch | undefined> {
  if (!hasRemote || worktrees.some((worktree) => worktree.error !== undefined)) return undefined;
  const names = originHead ? [originHead] : FALLBACK_DEFAULTS;
  const detached = worktrees.filter((worktree) => worktree.branch === null && worktree.head !== null);
  const busy = [
    ...held,
    ...worktrees.flatMap((worktree) => worktree.branch ?? []),
    ...(await Promise.all(detached.map((worktree) => busyBranch(worktree.path)))).flatMap((name) => name ?? []),
  ];
  if (busy.some((name) => names.includes(name))) return undefined;
  const output = await git(mainPath, [
    "for-each-ref",
    "--format=%(refname)%00%(objectname)%00%(upstream)%00%(upstream:short)%00%(upstream:track)",
    // origin's branches too, for the commit the upstream is at
    ...names.flatMap((name) => [`refs/heads/${name}`, `refs/remotes/origin/${name}`]),
  ]).catch(() => "");
  return parseIdleDefault(output, names);
}

/** A worktree's state with the full commit id of its HEAD, which the state shortens. */
interface WorktreeRead {
  state: WorktreeState;
  oid: string | null;
}

async function readWorktree(worktreePath: string, isMain: boolean, hasRemote: boolean): Promise<WorktreeRead> {
  try {
    const output = await git(worktreePath, ["status", "--porcelain=v2", "--branch"]);
    const status = parseStatus(output);
    if (!status.upstream && status.head && hasRemote) {
      // No upstream to compare with (typical for agent worktrees): count commits on no remote at all.
      const count = await git(worktreePath, ["rev-list", "--count", "HEAD", "--not", "--remotes"]);
      status.ahead = Number(count.trim()) || 0;
    }
    const oid = /^# branch\.oid ([0-9a-f]+)$/m.exec(output)?.[1] ?? null;
    return { state: { path: worktreePath, isMain, ...status }, oid };
  } catch (error) {
    const state: WorktreeState = {
      path: worktreePath,
      isMain,
      ...parseStatus(""),
      error: error instanceof Error ? error.message : String(error),
    };
    return { state, oid: null };
  }
}

/** The latest commit on the main worktree's HEAD, with its full id so a moved HEAD can be noticed. */
async function readLastCommit(mainPath: string): Promise<{ oid: string | null; lastCommit: LocalRepo["lastCommit"] }> {
  try {
    const [oid = "", subject = "", date = ""] = (await git(mainPath, ["log", "-1", "--format=%H%x00%s%x00%cI"]))
      .trim()
      .split("\0");
    return { oid: oid || null, lastCommit: date ? { subject, date } : null };
  } catch {
    return { oid: null, lastCommit: null };
  }
}

/** The git folder of one worktree, found from its `.git` folder or file without running git. */
async function gitDirOf(dir: string): Promise<string | null> {
  const dotGit = path.join(dir, ".git");
  try {
    if ((await stat(dotGit)).isDirectory()) return dotGit;
    // a linked worktree or a separate git folder: ".git" is a file naming the real one
    const gitDir = /^gitdir: (.+)$/m.exec(await readFile(dotGit, "utf8"))?.[1]?.trim();
    return gitDir ? path.resolve(dir, gitDir) : null;
  } catch {
    return null;
  }
}

/**
 * The git folder a clone's worktrees share, found from the `.git` folder or file without running
 * git, or null when it cannot be found.
 */
async function commonDir(dir: string): Promise<string | null> {
  const gitDir = await gitDirOf(dir);
  if (!gitDir) return null;
  const common = await readFile(path.join(gitDir, "commondir"), "utf8").catch(() => null);
  return common ? path.resolve(gitDir, common.trim()) : gitDir;
}

/** A file stamp this recent may be followed by a change within the same timestamp, so it is not trusted. */
const RACY_MS = 2_000;

/**
 * A stamp of the clone's worktree folder, config file and origin/HEAD. Adding or removing a
 * worktree changes the folder's modification time, editing the config (remote, upstreams) changes
 * the file's, and `git remote set-head` rewrites origin/HEAD (a symbolic ref is never packed).
 * Null means the stamp cannot be trusted, so the clone is read again next time.
 */
async function layoutStamp(common: string | null): Promise<string | null> {
  if (!common) return null;
  const now = Date.now();
  const parts: string[] = [];
  for (const name of ["worktrees", "config", "refs/remotes/origin/HEAD"]) {
    const info = await stat(path.join(common, name)).catch(() => null);
    if (info && now - info.mtimeMs < RACY_MS) return null;
    parts.push(info ? `${name}:${info.ino}:${info.mtimeMs}` : `${name}:-`);
  }
  return parts.join(" ");
}

/** A candidate folder resolved to the clone it belongs to. */
interface CandidateRead {
  mainPath: string;
  entries: WorktreeEntry[];
  common: string | null;
  stamp: string | null;
}

async function readCandidate(candidate: string): Promise<CandidateRead> {
  const common = await commonDir(candidate);
  // stamped before listing, so a change made while listing shows up next time
  const stamp = await layoutStamp(common);
  const entries = parseWorktreeList(await git(candidate, ["worktree", "list", "--porcelain"]));
  return { mainPath: entries[0]?.path ?? candidate, entries, common, stamp };
}

/** One clone as last read, with what tells whether its layout or last commit is out of date. */
interface CloneState {
  repo: LocalRepo;
  /** The main entry is a bare repo, so there is no main worktree status to follow HEAD by. */
  bare: boolean;
  common: string | null;
  stamp: string | null;
  /** Full id of the commit `repo.lastCommit` describes. */
  lastOid: string | null;
  /** The branch origin/HEAD named when the layout was read. */
  originHead: string | null;
  /** Branches of worktrees whose folder is gone, which git still counts as checked out. */
  held: string[];
}

/** The repo with `idleDefault` set from its worktrees as they are now, or left out. */
async function withIdleDefault(repo: LocalRepo, clone: Pick<CloneState, "originHead" | "held">): Promise<LocalRepo> {
  const { idleDefault: _old, ...rest } = repo;
  const idleDefault = await readIdleDefault(
    repo.path,
    clone.originHead,
    repo.origin !== null,
    repo.worktrees,
    clone.held,
  );
  return idleDefault ? { ...rest, idleDefault } : rest;
}

async function readClone(read: CandidateRead): Promise<CloneState> {
  const { mainPath, entries } = read;
  const origin = await git(mainPath, ["config", "--get", "remote.origin.url"]).then(
    (out) => out.trim() || null,
    () => null,
  );
  const [last, reads, originHead] = await Promise.all([
    readLastCommit(mainPath),
    Promise.all(
      entries
        .filter((entry) => !entry.bare && !entry.prunable)
        .map((entry) => readWorktree(entry.path, entry.path === mainPath, origin !== null)),
    ),
    origin ? readOriginHead(mainPath) : null,
  ]);
  const held = entries.flatMap((entry) => (entry.prunable && entry.branch ? [entry.branch] : []));
  const repo = await withIdleDefault(
    {
      path: mainPath,
      name: path.basename(mainPath),
      origin,
      slug: parseSlug(origin),
      worktrees: reads.map((read) => read.state),
      lastCommit: last.lastCommit,
    },
    { originHead, held },
  );
  return {
    repo,
    bare: entries[0]?.bare ?? false,
    common: read.common,
    stamp: read.stamp,
    lastOid: last.oid,
    originHead,
    held,
  };
}

function failedClone(candidate: string, error: unknown): CloneState {
  return {
    repo: {
      path: candidate,
      name: path.basename(candidate),
      origin: null,
      slug: null,
      worktrees: [],
      lastCommit: null,
      error: error instanceof Error ? error.message : String(error),
    },
    bare: false,
    common: null,
    stamp: null,
    lastOid: null,
    originHead: null,
    held: [],
  };
}

/** Direct children of a root folder that look like git repos; throws when the folder cannot be read. */
async function listClones(root: string): Promise<string[]> {
  const children = await readdir(root, { withFileTypes: true });
  return children
    .filter((child) => child.isDirectory() && !child.name.startsWith("."))
    .map((child) => path.join(root, child.name))
    .filter((child) => existsSync(path.join(child, ".git")));
}

/** Direct children of a root folder that look like git repos; none when the folder cannot be read. */
export function scanRoot(root: string): Promise<string[]> {
  return listClones(root).catch(() => []);
}

/** Why a folder could not be read, in words, from the error code readdir gave. */
const READ_PROBLEMS: Record<string, string> = {
  ENOENT: "Folder not found.",
  ENOTDIR: "Not a folder.",
  EACCES: "No permission to read this folder.",
  EPERM: "No permission to read this folder.",
};

/**
 * How many git repos of a folder to scan reach the board, or why none do: it cannot be read, it
 * holds no clones, every clone in it is in `excluded`, or it is a clone itself (its parent was meant).
 */
export async function rootStatus(root: string, excluded: string[] = []): Promise<RootStatus> {
  let clones: string[];
  try {
    clones = await listClones(root);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    const problem = READ_PROBLEMS[code] ?? (error instanceof Error ? error.message : String(error));
    return { path: root, repos: 0, problem };
  }
  const skip = new Set(excluded);
  const repos = clones.filter((clone) => !skip.has(clone)).length;
  if (repos > 0) return { path: root, repos, problem: null };
  if (clones.length > 0) {
    const problem = `Every repository in it (${clones.length}) is removed from the board. Bring them back under Removed from the board.`;
    return { path: root, repos: 0, problem };
  }
  const problem = existsSync(path.join(root, ".git"))
    ? "This folder is a repository itself. Add the folder that holds it, or add it under Individual repositories."
    : "No git repositories directly inside.";
  return { path: root, repos: 0, problem };
}

/** Every folder to inspect: the git repos directly under the roots plus the listed paths, sorted. */
async function findCandidates(roots: string[], repos: string[], skip: Set<string>): Promise<string[]> {
  const candidates = new Set<string>(repos.filter((repo) => !skip.has(repo)));
  for (const found of await Promise.all(roots.map(scanRoot))) {
    for (const candidate of found) if (!skip.has(candidate)) candidates.add(candidate);
  }
  return [...candidates].sort();
}

/**
 * How much a local action may have changed. `worktree`: only the named worktrees (commit, switch).
 * `clone`: every worktree of the clone, because remote-tracking branches moved (push, pull, fetch).
 * `layout`: the clone may also have gained or lost a worktree or remote, so it is read from scratch.
 */
export type LocalScope = "worktree" | "clone" | "layout";

/**
 * Reads the local repos and remembers each clone's layout (worktree list, origin, last commit)
 * apart from its worktrees' status. A scan only reruns `git status` per worktree unless something
 * shows the layout changed: different settings, a repo appearing or disappearing under a root, a
 * new stamp on the clone's worktree folder or config file, a worktree folder gone, or a new commit
 * on the main worktree for the last commit. A full scan reads everything again.
 */
export class LocalScanner {
  private settings: { roots: string[]; repos: string[]; excluded: string[] } | null = null;
  private candidates: string[] = [];
  private clones = new Map<string, CloneState>();

  /** Read every repo, from scratch when `full` is set or the settings changed. */
  async scan(roots: string[], repos: string[], excluded: string[], full = false): Promise<LocalRepo[]> {
    const skip = new Set(excluded);
    const candidates = await findCandidates(roots, repos, skip);
    const settings = { roots, repos, excluded };
    const same = JSON.stringify(settings) === JSON.stringify(this.settings);
    if (full || !same || candidates.join("\n") !== this.candidates.join("\n")) {
      return this.scanAll(settings, candidates, skip);
    }
    const kept = await Promise.all([...this.clones.values()].map((clone) => this.update(clone, "clone")));
    return kept.every(Boolean) ? this.list() : this.scanAll(settings, candidates, skip);
  }

  /**
   * Read again only the clones that own the given paths (a clone's main path or any of its
   * worktrees), as far as `scope` says. Paths not on the board are ignored.
   */
  async refresh(paths: string[], scope: LocalScope): Promise<LocalRepo[]> {
    const wanted = new Set(paths);
    const jobs: Promise<boolean>[] = [];
    for (const clone of this.clones.values()) {
      const named = clone.repo.worktrees
        .filter((worktree) => wanted.has(worktree.path))
        .map((worktree) => worktree.path);
      if (wanted.has(clone.repo.path) || named.length > 0) {
        // naming the clone by its main path means its main worktree
        const only = new Set([...named, ...(wanted.has(clone.repo.path) ? [clone.repo.path] : [])]);
        jobs.push(this.update(clone, scope, only));
      }
    }
    const kept = await Promise.all(jobs);
    if (kept.every(Boolean) || !this.settings) return this.list();
    const { roots, repos, excluded } = this.settings;
    return this.scan(roots, repos, excluded, true);
  }

  private list(): LocalRepo[] {
    return [...this.clones.values()].map((clone) => clone.repo).sort((a, b) => a.path.localeCompare(b.path));
  }

  /**
   * Clones are identified by their main worktree, so a linked worktree never shows up as its own repo.
   * Clones whose main path is skipped are left out, whichever way they were found.
   */
  private async scanAll(
    settings: { roots: string[]; repos: string[]; excluded: string[] },
    candidates: string[],
    skip: Set<string>,
  ): Promise<LocalRepo[]> {
    const byMainPath = new Map<string, Promise<CloneState>>();
    await Promise.all(
      candidates.map(async (candidate) => {
        try {
          const read = await readCandidate(candidate);
          if (!byMainPath.has(read.mainPath)) byMainPath.set(read.mainPath, readClone(read));
        } catch (error) {
          byMainPath.set(candidate, Promise.resolve(failedClone(candidate, error)));
        }
      }),
    );
    // a linked worktree listed on its own leads to its main clone, which may be the one excluded
    const clones = (await Promise.all(byMainPath.values())).filter((clone) => !skip.has(clone.repo.path));
    this.clones = new Map(clones.map((clone) => [clone.repo.path, clone]));
    this.settings = settings;
    this.candidates = candidates;
    return this.list();
  }

  /**
   * Bring one clone up to date: read it from scratch when its layout may have changed, otherwise
   * rerun status for its worktrees (only those in `only` for the `worktree` scope). Answers false
   * when the folder now belongs to another clone, which only a full scan can sort out.
   */
  private async update(clone: CloneState, scope: LocalScope, only: Set<string> = new Set()): Promise<boolean> {
    const { repo } = clone;
    const stamp = await layoutStamp(clone.common);
    const reshaped =
      scope === "layout" ||
      repo.error !== undefined ||
      stamp === null ||
      stamp !== clone.stamp ||
      !repo.worktrees.every((worktree) => existsSync(worktree.path));
    if (reshaped) {
      try {
        const read = await readCandidate(repo.path);
        if (read.mainPath !== repo.path) return false;
        this.clones.set(repo.path, await readClone(read));
      } catch (error) {
        this.clones.set(repo.path, failedClone(repo.path, error));
      }
      return true;
    }
    const targets = repo.worktrees.filter((worktree) => scope !== "worktree" || only.has(worktree.path));
    const [reads, last] = await Promise.all([
      Promise.all(targets.map((worktree) => readWorktree(worktree.path, worktree.isMain, repo.origin !== null))),
      // a bare main clone has no status to follow its HEAD by, so its last commit is read each time,
      // also for one worktree: a commit there moves the branch the bare HEAD names, when it is that one
      clone.bare ? readLastCommit(repo.path) : null,
    ]);
    const fresh = new Map(reads.map((read) => [read.state.path, read]));
    const main = fresh.get(repo.path);
    const moved = main !== undefined && main.oid !== clone.lastOid;
    const latest = last ?? (moved ? await readLastCommit(repo.path) : null);
    // new objects throughout: the board compares the new list with the one it holds; the default
    // branch is read again each time, as a fetch or a switch in any worktree may have moved it
    this.clones.set(repo.path, {
      ...clone,
      repo: await withIdleDefault(
        {
          ...repo,
          worktrees: repo.worktrees.map((worktree) => fresh.get(worktree.path)?.state ?? worktree),
          lastCommit: latest ? latest.lastCommit : repo.lastCommit,
        },
        clone,
      ),
      lastOid: latest ? latest.oid : clone.lastOid,
    });
    return true;
  }
}

/**
 * Find and inspect every repo under the given root folders plus the individually listed paths.
 * Clones are identified by their main worktree, so a linked worktree never shows up as its own repo.
 * Clones whose main path is in `excluded` are left out, whichever way they were found.
 */
export async function readLocalRepos(roots: string[], repos: string[], excluded: string[] = []): Promise<LocalRepo[]> {
  return new LocalScanner().scan(roots, repos, excluded, true);
}

/** Whether a clone has the commit `sha` (a full id), so it was fetched. */
export async function hasCommit(cwd: string, sha: string): Promise<boolean> {
  return git(cwd, ["cat-file", "-e", `${sha}^{commit}`]).then(
    () => true,
    () => false,
  );
}

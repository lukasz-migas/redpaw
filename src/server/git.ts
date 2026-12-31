/** Read-only inspection of local clones through the installed git binary. Writes are in gitActions.ts. */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { IdleDefaultBranch, LocalRepo, RootStatus, WorktreeState } from "../shared/types.ts";
import { commandText, noteCommand, Refusal } from "./history.ts";

/** Git processes that work on local files only, at once. */
const MAX_LOCAL_PROCESSES = 8;
/** Git processes that talk to a remote, at once: a pool of their own (see `git`). */
const MAX_NETWORK_PROCESSES = 4;
/** Commits and pushes at once: a pool of their own, since their hooks may run for minutes. */
const MAX_HOOKED_PROCESSES = 4;
/** The subcommands that talk to a remote, and can wait on it for as long as their timeout. */
const NETWORK_COMMANDS = new Set(["fetch", "pull", "push", "ls-remote"]);
/** The subcommands that run commit and push hooks (gitActions gives them a longer timeout). */
const HOOKED_COMMANDS = new Set(["commit", "push", "hook"]);
/** Limit each stream kept with a commit or push in action history. */
const HISTORY_OUTPUT_CHARS = 16_000;
const GIT_TIMEOUT_MS = 15_000;
/** How long git (or its process group) has to end after SIGTERM before it gets SIGKILL. */
const GROUP_KILL_GRACE_MS = 5_000;

/** At most `size` jobs at once; the rest wait in order. */
export class Pool {
  private running = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly size: number;

  constructor(size: number) {
    this.size = size;
  }

  async run<T>(job: () => Promise<T>): Promise<T> {
    if (this.running < this.size) this.running += 1;
    else await new Promise<void>((resolve) => this.waiting.push(resolve)); // given a slot, see below
    try {
      return await job();
    } finally {
      // the slot goes straight to the next job: freeing it first would let a job that arrives
      // before the next one wakes take it too
      const next = this.waiting.shift();
      if (next) next();
      else this.running -= 1;
    }
  }
}

const localPool = new Pool(MAX_LOCAL_PROCESSES);
const networkPool = new Pool(MAX_NETWORK_PROCESSES);
const hookedPool = new Pool(MAX_HOOKED_PROCESSES);

/** The git subcommand in `args`, as in "commit" (empty when there is none). */
function subcommand(args: string[]): string {
  return args.find((arg) => !arg.startsWith("-")) ?? "";
}

/**
 * What keeps git from waiting on a prompt nobody will answer: its own password prompt, an askpass
 * program (an empty GIT_ASKPASS also skips `core.askPass` and SSH_ASKPASS, such as an editor's
 * helper inherited from the terminal redpaw was started in), a Git Credential Manager sign-in
 * window, and ssh's askpass program. ssh's passphrase and host-key questions need a terminal,
 * which network commands and writes do not have (they run in a session of their own, see
 * runProcess), so ssh fails at once instead. Writes use it too: hooks and LFS filters may fetch.
 */
export const NO_PROMPT_ENV: Record<string, string> = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
  GCM_INTERACTIVE: "never",
  SSH_ASKPASS_REQUIRE: "never",
};

/** ssh gives up on a host it cannot reach (VPN off) after this, not the system's minute or more. */
const SSH_COMMAND = "ssh -o BatchMode=yes -o ConnectTimeout=10";

/**
 * The environment for a command run in `cwd` that talks to a remote: NO_PROMPT_ENV, then `extra`,
 * and SSH_COMMAND unless the user chose their ssh command already. GIT_SSH_COMMAND wins over
 * GIT_SSH and over `core.sshCommand`, so it is set only when none of the three is.
 */
export async function networkEnv(cwd: string, extra: Record<string, string> = {}): Promise<Record<string, string>> {
  const env = { ...NO_PROMPT_ENV, ...extra };
  const chosen = { ...process.env, ...env };
  if (chosen.GIT_SSH_COMMAND || chosen.GIT_SSH) return env;
  // git's own exit code 1 is "not set"; outside a clone it reads the user's global config
  const config = await runGit(cwd, ["config", "--get", "core.sshCommand"], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
    env,
  });
  return config.stdout.toString().trim() ? env : { ...env, GIT_SSH_COMMAND: SSH_COMMAND };
}

/** What a finished process left behind. */
export interface Outcome {
  stdout: Buffer;
  stderr: string;
  /** The exit code, or null when a signal ended the process. */
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Why redpaw stopped the process itself, if it did. */
  stopped: "timeout" | "too large" | null;
  /** The process could not be started, as in "spawn git ENOENT". */
  startError: Error | null;
}

export interface RunOptions {
  timeout: number;
  maxBuffer: number;
  env?: Record<string, string>;
  group?: boolean;
  onStdout?: (chunk: Buffer) => void;
}

/** The process groups started with `group` that are still running, by the pid that leads each. */
const liveGroups = new Set<number>();
const SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * The server is being stopped by a signal: stop the groups still running too (with SIGTERM, which
 * also reaches a hook's background jobs, where SIGINT is ignored), then stop as the signal would
 * have without this handler. A group has a session of its own, so Ctrl+C in the server's terminal
 * no longer reaches it: a commit's hooks would go on (and could still commit) after redpaw quit.
 * Listening only while a group runs leaves the server's own handling alone otherwise.
 */
function forwardShutdown(signal: NodeJS.Signals): void {
  for (const pid of liveGroups) signalGroup(pid, "SIGTERM");
  for (const name of SHUTDOWN_SIGNALS) process.removeListener(name, forwardShutdown);
  process.removeListener("exit", stopGroupsOnExit);
  process.kill(process.pid, signal);
}

/** The server is exiting (process.exit): stop the groups still running. */
function stopGroupsOnExit(): void {
  for (const pid of liveGroups) signalGroup(pid, "SIGTERM");
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // the group has ended
  }
}

function watchGroup(pid: number): void {
  if (liveGroups.size === 0) {
    for (const name of SHUTDOWN_SIGNALS) process.on(name, forwardShutdown);
    process.on("exit", stopGroupsOnExit);
  }
  liveGroups.add(pid);
}

function unwatchGroup(pid: number): void {
  if (!liveGroups.delete(pid) || liveGroups.size > 0) return;
  for (const name of SHUTDOWN_SIGNALS) process.removeListener(name, forwardShutdown);
  process.removeListener("exit", stopGroupsOnExit);
}

/**
 * Run a program once and wait until it and everything holding its output have ended. On a
 * timeout, or output above `maxBuffer` (stdout and stderr each), it is sent SIGTERM and, if it is
 * still there GROUP_KILL_GRACE_MS later, SIGKILL. When `onStdout` is supplied, stdout is streamed
 * to that callback instead of being buffered or counting against `maxBuffer`.
 *
 * With `group`, it runs in a process group (and session) of its own, so without a terminal, and
 * those signals go to the whole group: the hooks git started too. Stopping git alone leaves a
 * slow hook running, still changing files, and holding the output open, so the answer waits for
 * it anyway. The SIGKILL still goes out when git has ended by then: a hook that ignores SIGTERM
 * and let go of the output would otherwise run on. Node's execFile ignores `detached`, so this
 * uses spawn.
 */
export function runProcess(command: string, args: string[], cwd: string, options: RunOptions): Promise<Outcome> {
  // Windows has no process groups to signal, and a detached process there gets a console window
  const group = Boolean(options.group) && process.platform !== "win32";
  return new Promise<Outcome>((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      detached: group,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pid = child.pid;
    if (group && pid !== undefined) watchGroup(pid);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const sizes = { stdout: 0, stderr: 0 };
    let stopped: Outcome["stopped"] = null;
    let startError: Error | null = null;

    const signal = (name: NodeJS.Signals) => {
      if (group && pid !== undefined) signalGroup(pid, name);
      else child.kill(name);
    };
    const stop = (why: NonNullable<Outcome["stopped"]>) => {
      if (stopped) return;
      stopped = why;
      signal("SIGTERM");
      // a hook that ignores SIGTERM would hold the output open and the answer would never come, or
      // let go of it and run on; this one is not cancelled when the process ends
      setTimeout(() => {
        signal("SIGKILL");
        if (group && pid !== undefined) unwatchGroup(pid);
      }, GROUP_KILL_GRACE_MS).unref();
    };
    const collect = (stream: "stdout" | "stderr", into: Buffer[]) => (chunk: Buffer) => {
      sizes[stream] += chunk.length;
      if (sizes[stream] > options.maxBuffer) stop("too large");
      else into.push(chunk);
    };
    child.stdout.on("data", options.onStdout ?? collect("stdout", stdout));
    child.stderr.on("data", collect("stderr", stderr));
    const timer = setTimeout(() => stop("timeout"), options.timeout);

    let settled = false;
    const finish = (code: number | null, exitSignal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // a stopped group stays watched until its SIGKILL has gone out
      if (group && pid !== undefined && !stopped) unwatchGroup(pid);
      const text = Buffer.concat(stderr).toString();
      resolve({ stdout: Buffer.concat(stdout), stderr: text, code, signal: exitSignal, stopped, startError });
    };
    child.on("error", (error) => {
      startError = error;
      finish(null, null);
    });
    child.on("close", finish);
  });
}

/** Run git once (see runProcess). */
function runGit(cwd: string, args: string[], options: RunOptions): Promise<Outcome> {
  // --no-optional-locks keeps background polling from blocking the user's own git commands
  return runProcess("git", ["--no-optional-locks", ...args], cwd, options);
}

/** Bound a stream or failure message and remove terminal formatting. */
function terminalTail(value: string): string {
  const text = stripVTControlCharacters(value).trim();
  return text.length > HISTORY_OUTPUT_CHARS ? `[Earlier output omitted]\n${text.slice(-HISTORY_OUTPUT_CHARS)}` : text;
}

/** Keep both streams of a recorded Git write. */
function hookedOutput(outcome: Outcome): string | undefined {
  const stdout = terminalTail(outcome.stdout.toString());
  const stderr = terminalTail(outcome.stderr);
  const streams = Object.entries({ stdout, stderr }).flatMap(([name, value]) => {
    return value ? [`${name}\n${value}`] : [];
  });
  return streams.join("\n\n") || undefined;
}

/**
 * Run git in a directory and return stdout. At most MAX_LOCAL_PROCESSES run at once, and apart
 * from those MAX_NETWORK_PROCESSES of the commands that talk to a remote and MAX_HOOKED_PROCESSES
 * commits and pushes.
 * `timeout` (milliseconds) and `env` (added to the server's environment) are for the slower
 * commands that talk to a remote. `okCodes` lists exit codes that still count as success, such
 * as 1 from `git diff --no-index` when the files differ. `group` stops git's hooks with it on a
 * timeout (see runGit); writes use it. Commands that talk to a remote always run as a group,
 * with networkEnv. `expectedBranch` guards a pull against checkout changes while waiting for its
 * network slot. `onOutput` receives bounded terminal output from commands that run hooks.
 * `onStdout` streams raw stdout to the caller and leaves the returned string empty.
 * `beforeNetwork` can revalidate the target in its network slot, using only local reads.
 */
export async function git(
  cwd: string,
  args: string[],
  options: {
    timeout?: number;
    env?: Record<string, string>;
    okCodes?: number[];
    group?: boolean;
    onOutput?: (output: string) => void;
    onStdout?: (chunk: Buffer) => void;
    expectedBranch?: string;
    beforeNetwork?: () => Promise<void>;
  } = {},
): Promise<string> {
  const command = subcommand(args);
  const network = NETWORK_COMMANDS.has(command);
  // "fetch all" with eight unreachable remotes, or four pushes whose pre-push hooks run the tests,
  // would otherwise hold every process for minutes, and the status scan, diffs and background
  // fetches would wait behind them
  const hooked = HOOKED_COMMANDS.has(command);
  const pool = hooked ? hookedPool : network ? networkPool : localPool;
  return pool.run(async () => {
    const env = network ? await networkEnv(cwd, options.env) : options.env;
    if (network) await options.beforeNetwork?.();
    const { expectedBranch } = options;
    if (command === "pull" && expectedBranch !== undefined) {
      const head = await git(cwd, ["symbolic-ref", "-q", "HEAD"], { okCodes: [1] });
      if (head.trim() !== `refs/heads/${expectedBranch}`)
        throw new Refusal(`The worktree is no longer on ${expectedBranch}`);
    }
    const done = noteCommand(() => commandText("git", ["--no-optional-locks", ...args]));
    const timeout = options.timeout ?? GIT_TIMEOUT_MS;
    const outcome = await runGit(cwd, args, {
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      env,
      onStdout: options.onStdout,
      // without a terminal, and a timeout stops ssh too, which would hold git's output open
      group: options.group ?? network,
    });
    const ok = succeeded(outcome) || (outcome.code !== null && options.okCodes?.includes(outcome.code) === true);
    const failure = ok && !outcome.stopped ? null : failureText(outcome, `git ${command}`, timeout);
    const error = hooked && failure !== null ? terminalTail(failure) || `git ${command} failed` : failure;
    const output = hooked ? (hookedOutput(outcome) ?? error ?? undefined) : undefined;
    done(error === null, output);
    if (output) options.onOutput?.(output);
    if (error !== null) throw new Error(error);
    return outcome.stdout.toString();
  });
}

/** Run git and return stdout as bytes, for file contents that may not be text. Fails above `maxBytes`. */
export async function gitBytes(cwd: string, args: string[], maxBytes: number): Promise<Buffer> {
  return localPool.run(async () => {
    const outcome = await runGit(cwd, args, { timeout: GIT_TIMEOUT_MS, maxBuffer: maxBytes });
    if (!succeeded(outcome))
      throw new Error(failureText({ ...outcome, stdout: Buffer.alloc(0) }, `git ${subcommand(args)}`, GIT_TIMEOUT_MS));
    return outcome.stdout;
  });
}

/** Whether a process ran and exited with 0. */
export function succeeded(outcome: Outcome): boolean {
  return outcome.code === 0 && !outcome.stopped && !outcome.startError;
}

/** The end of stdout a failure shows when stderr is empty: enough for "nothing to commit". */
const STDOUT_IN_FAILURE = 2000;

/**
 * Why a command failed, for the person who asked for it: what it wrote to stderr, else the end of
 * what it wrote to stdout ("nothing to commit" goes there), else a plain reason. A timeout or too
 * much output says so even when something was written first. `command` names it, as in "git
 * commit": never the arguments, which hold the whole commit message and every path.
 */
export function failureText(outcome: Outcome, command: string, timeoutMs: number): string {
  command = command.trim();
  if (outcome.startError) return outcome.startError.message;
  if (outcome.stopped === "too large") return `${command} wrote more output than redpaw reads`;
  if (outcome.stopped === "timeout") return `${command} timed out after ${timeoutMs / 1000} s`;
  const out = outcome.stdout.toString().trim();
  const written =
    outcome.stderr.trim() || (out.length > STDOUT_IN_FAILURE ? `...${out.slice(-STDOUT_IN_FAILURE)}` : out);
  if (written) return written;
  if (outcome.code !== null) return `${command} failed with exit code ${outcome.code}`;
  return `${command} was stopped by ${outcome.signal}`;
}

/**
 * The start of a remote URL that points at github.com itself: scp-like `git@github.com:`, or an
 * ssh, git or https URL whose host is github.com (https may carry a user and password). A lookalike
 * host, a path that merely contains "github.com", or an ssh host alias does not match.
 */
const GITHUB_REMOTE =
  /^(?:git@(?:www\.)?github\.com:\/?|(?:ssh:\/\/(?:git@)?|git:\/\/|https:\/\/(?:[^@/\s]+@)?)(?:www\.)?github\.com(?::\d+)?\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i;

/** Extract "owner/name" from a github.com remote URL, or null for anything else. */
export function parseSlug(url: string | null): string | null {
  if (!url) return null;
  const match = GITHUB_REMOTE.exec(url.trim());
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
  worktrees: Pick<WorktreeState, "path" | "branch" | "error">[],
  held: string[],
  env?: Record<string, string>,
): Promise<IdleDefaultBranch | undefined> {
  if (!hasRemote || worktrees.some((worktree) => worktree.error !== undefined)) return undefined;
  const names = originHead ? [originHead] : FALLBACK_DEFAULTS;
  const detached = worktrees.filter((worktree) => worktree.branch === null);
  const busy = [
    ...held,
    ...worktrees.flatMap((worktree) => worktree.branch ?? []),
    ...(await Promise.all(detached.map((worktree) => busyBranch(worktree.path)))).flatMap((name) => name ?? []),
  ];
  if (busy.some((name) => names.includes(name))) return undefined;
  const output = await git(
    mainPath,
    [
      "for-each-ref",
      "--format=%(refname)%00%(objectname)%00%(upstream)%00%(upstream:short)%00%(upstream:track)",
      // origin's branches too, for the commit the upstream is at
      ...names.flatMap((name) => [`refs/heads/${name}`, `refs/remotes/origin/${name}`]),
    ],
    { env },
  ).catch(() => "");
  return parseIdleDefault(output, names);
}

/** A worktree's state with the full commit id of its HEAD, which the state shortens. */
interface WorktreeRead {
  state: WorktreeState;
  oid: string | null;
}

async function readWorktree(worktreePath: string, isMain: boolean, hasRemote: boolean): Promise<WorktreeRead> {
  try {
    const output = await git(worktreePath, ["status", "--porcelain=v2", "--branch", "--untracked-files=all"]);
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
  const idleDefault = await readIdleDefault(repo.path, clone.originHead, repo.origin, repo.worktrees, clone.held);
  return idleDefault ? { ...rest, idleDefault } : rest;
}

/** The configured origin URL, kept on the server. */
async function originOf(cwd: string): Promise<string | null> {
  return git(cwd, ["config", "--get", "remote.origin.url"]).then(
    (out) => out.trim() || null,
    () => null,
  );
}

async function readClone(read: CandidateRead): Promise<CloneState> {
  const { mainPath, entries } = read;
  const origin = await originOf(mainPath);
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
      origin: origin !== null,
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

/** Read a tracked clone's layout without refreshing each checkout's status or contacting a remote. */
export async function readTrackedClone(cwd: string, includeDefault: boolean) {
  const entries = parseWorktreeList(await git(cwd, ["worktree", "list", "--porcelain"]));
  if (entries[0]?.path !== cwd) throw new Refusal("This path no longer names the tracked clone");
  const origin = await originOf(cwd);
  const worktrees = entries.filter((entry) => !entry.bare && !entry.prunable);
  const held = entries.flatMap((entry) => (entry.prunable && entry.branch ? [entry.branch] : []));
  const idleDefault =
    includeDefault && origin !== null
      ? await readIdleDefault(cwd, await readOriginHead(cwd), true, worktrees, held, { GIT_NO_LAZY_FETCH: "1" })
      : undefined;
  return { path: cwd, origin: origin !== null, slug: parseSlug(origin), worktrees, idleDefault };
}

/** Last known fetch time from FETCH_HEAD. Remote-tracking refs are shared by the worktrees. */
export async function lastFetch(cwd: string): Promise<string | null> {
  const file = await git(cwd, ["rev-parse", "--git-path", "FETCH_HEAD"]).catch(() => null);
  if (!file) return null;
  const info = await stat(path.resolve(cwd, file.trim())).catch(() => null);
  return info?.mtime.toISOString() ?? null;
}

function failedClone(candidate: string, error: unknown): CloneState {
  return {
    repo: {
      path: candidate,
      name: path.basename(candidate),
      origin: false,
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
async function findCandidates(
  roots: string[],
  repos: string[],
  skip: Set<string>,
  rootErrors: Map<string, string>,
): Promise<string[]> {
  const candidates = new Set<string>(repos.filter((repo) => !skip.has(repo)));
  const foundByRoot = await Promise.all(
    roots.map((root) =>
      listClones(root).catch((error: unknown) => {
        rootErrors.set(root, error instanceof Error ? error.message : String(error));
        return [];
      }),
    ),
  );
  for (const found of foundByRoot) {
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
  /** Roots whose directory enumeration failed during the last scan. */
  readonly rootErrors = new Map<string, string>();
  private settings: { roots: string[]; repos: string[]; excluded: string[] } | null = null;
  private candidates: string[] = [];
  private clones = new Map<string, CloneState>();

  /** Read every repo, from scratch when `full` is set or the settings changed. */
  async scan(roots: string[], repos: string[], excluded: string[], full = false): Promise<LocalRepo[]> {
    const skip = new Set(excluded);
    this.rootErrors.clear();
    const candidates = await findCandidates(roots, repos, skip, this.rootErrors);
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

  /** The git folder shared by the worktrees of each clone that could be read, by the clone's main path. */
  gitDirs(): Map<string, string> {
    return new Map([...this.clones].flatMap(([main, { common }]) => (common ? [[main, common]] : [])));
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
      Promise.all(targets.map((worktree) => readWorktree(worktree.path, worktree.isMain, repo.origin))),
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

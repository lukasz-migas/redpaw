/** Read-only inspection of local clones through the installed git binary. Writes are in gitActions.ts. */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import type { LocalRepo, WorktreeState } from "../shared/types.ts";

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
        execFile(
          "git",
          // --no-optional-locks keeps background polling from blocking the user's own git commands
          ["--no-optional-locks", ...args],
          {
            cwd,
            timeout: options.timeout ?? GIT_TIMEOUT_MS,
            maxBuffer: 16 * 1024 * 1024,
            env: options.env ? { ...process.env, ...options.env } : process.env,
          },
          (error, stdout, stderr) => {
            const ok = !error || (typeof error.code === "number" && options.okCodes?.includes(error.code));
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
}

/** Parse `git worktree list --porcelain`. The main worktree is always first. */
export function parseWorktreeList(output: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  for (const block of output.split(/\n\n+/)) {
    let entry: WorktreeEntry | null = null;
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) {
        entry = { path: line.slice("worktree ".length), bare: false, prunable: false };
      } else if (entry && line === "bare") entry.bare = true;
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

async function readWorktree(worktreePath: string, isMain: boolean, hasRemote: boolean): Promise<WorktreeState> {
  try {
    const status = parseStatus(await git(worktreePath, ["status", "--porcelain=v2", "--branch"]));
    if (!status.upstream && status.head && hasRemote) {
      // No upstream to compare with (typical for agent worktrees): count commits on no remote at all.
      const count = await git(worktreePath, ["rev-list", "--count", "HEAD", "--not", "--remotes"]);
      status.ahead = Number(count.trim()) || 0;
    }
    return { path: worktreePath, isMain, ...status };
  } catch (error) {
    return {
      path: worktreePath,
      isMain,
      ...parseStatus(""),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function readRepo(mainPath: string, entries: WorktreeEntry[]): Promise<LocalRepo> {
  const origin = await git(mainPath, ["config", "--get", "remote.origin.url"]).then(
    (out) => out.trim() || null,
    () => null,
  );
  const [lastCommit, worktrees] = await Promise.all([
    git(mainPath, ["log", "-1", "--format=%s%x00%cI"]).then(
      (out) => {
        const [subject = "", date = ""] = out.trim().split("\0");
        return date ? { subject, date } : null;
      },
      () => null,
    ),
    Promise.all(
      entries
        .filter((entry) => !entry.bare && !entry.prunable)
        .map((entry) => readWorktree(entry.path, entry.path === mainPath, origin !== null)),
    ),
  ]);
  return {
    path: mainPath,
    name: path.basename(mainPath),
    origin,
    slug: parseSlug(origin),
    worktrees,
    lastCommit,
  };
}

/** Direct children of a root folder that look like git repos. */
async function scanRoot(root: string): Promise<string[]> {
  const children = await readdir(root, { withFileTypes: true }).catch(() => []);
  return children
    .filter((child) => child.isDirectory() && !child.name.startsWith("."))
    .map((child) => path.join(root, child.name))
    .filter((child) => existsSync(path.join(child, ".git")));
}

/**
 * Find and inspect every repo under the given root folders plus the individually listed paths.
 * Clones are identified by their main worktree, so a linked worktree never shows up as its own repo.
 * Clones whose main path is in `excluded` are left out, whichever way they were found.
 */
export async function readLocalRepos(roots: string[], repos: string[], excluded: string[] = []): Promise<LocalRepo[]> {
  const skip = new Set(excluded);
  const candidates = new Set<string>(repos.filter((repo) => !skip.has(repo)));
  for (const found of await Promise.all(roots.map(scanRoot))) {
    for (const candidate of found) if (!skip.has(candidate)) candidates.add(candidate);
  }
  const byMainPath = new Map<string, Promise<LocalRepo>>();
  await Promise.all(
    [...candidates].map(async (candidate) => {
      try {
        const entries = parseWorktreeList(await git(candidate, ["worktree", "list", "--porcelain"]));
        const mainPath = entries[0]?.path ?? candidate;
        if (!byMainPath.has(mainPath)) byMainPath.set(mainPath, readRepo(mainPath, entries));
      } catch (error) {
        byMainPath.set(
          candidate,
          Promise.resolve({
            path: candidate,
            name: path.basename(candidate),
            origin: null,
            slug: null,
            worktrees: [],
            lastCommit: null,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    }),
  );
  // a linked worktree listed on its own leads to its main clone, which may be the one excluded
  const result = (await Promise.all(byMainPath.values())).filter((repo) => !skip.has(repo.path));
  return result.sort((a, b) => a.path.localeCompare(b.path));
}

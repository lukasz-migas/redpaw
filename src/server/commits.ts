/**
 * Read-only commit history of a worktree: the newest commits of its branch, one commit with the
 * files it changed, and the diff of one of those files. Nothing here writes to the clone.
 */

import { ALL_BRANCHES, type CommitQuery, isEmptyQuery } from "../shared/commitSearch.ts";
import { blobType, MAX_BLOB_BYTES } from "../shared/files.ts";
import type {
  BranchStats,
  CommitDetail,
  CommitFile,
  CommitLog,
  CommitPageStart,
  CommitSummary,
  RepoRefs,
} from "../shared/types.ts";
import { git, gitBytes } from "./git.ts";

/** Separators git puts between fields and between records; they never occur in names or refs. */
const FIELD = "\x1f";
const RECORD = "\x1e";

/** Each record starts with RECORD, so the `--shortstat` line git writes after it stays in the same record. */
const LOG_FORMAT = `%x1e${["%H", "%h", "%an", "%ae", "%aI", "%P", "%D", "%s"].join("%x1f")}`;
const SHORTSTAT = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/;

/** Files changed, lines added and lines deleted from the `--shortstat` line in `text`, zeros when there is none. */
export function parseShortstat(text: string): { fileCount: number; additions: number; deletions: number } {
  const stat = SHORTSTAT.exec(text);
  return { fileCount: Number(stat?.[1] ?? 0), additions: Number(stat?.[2] ?? 0), deletions: Number(stat?.[3] ?? 0) };
}
const SHOW_FORMAT = ["%H", "%h", "%an", "%ae", "%aI", "%P", "%D", "%s", "%cn", "%ce", "%cI", "%b"].join("%x1f");

/** File names from a request are names, never patterns. */
const LITERAL_ENV = { GIT_LITERAL_PATHSPECS: "1" };

/** Parse `git log --shortstat` output written with LOG_FORMAT. `unpushed` is left false. */
export function parseLog(output: string): CommitSummary[] {
  return output
    .split(RECORD)
    .filter((record) => record.trim() !== "")
    .map((record) => {
      // the fields fill the first line; the stat line, if the commit changed anything, follows
      const newline = record.indexOf("\n");
      const line = newline === -1 ? record : record.slice(0, newline);
      const [sha = "", shortSha = "", author = "", authorEmail = "", date = "", parents = "", refs = "", subject = ""] =
        line.split(FIELD);
      return {
        sha,
        shortSha,
        subject,
        author,
        authorEmail,
        date,
        parents: parents.split(" ").filter(Boolean),
        refs: refs.split(", ").filter(Boolean),
        unpushed: false,
        ...parseShortstat(newline === -1 ? "" : record.slice(newline)),
      };
    });
}

/**
 * Parse `git diff --name-status -z` and `git diff --numstat -z` of the same two trees into one
 * entry per file, in git's order.
 */
export function parseCommitFiles(nameStatus: string, numstat: string): CommitFile[] {
  const stats = new Map<string, Pick<CommitFile, "additions" | "deletions">>();
  const counts = numstat.split("\0");
  for (let i = 0; i < counts.length; i += 1) {
    const record = counts[i] ?? "";
    if (!record) continue;
    const firstTab = record.indexOf("\t");
    const secondTab = record.indexOf("\t", firstTab + 1);
    const added = record.slice(0, firstTab);
    const removed = record.slice(firstTab + 1, secondTab);
    let path = record.slice(secondTab + 1);
    if (path === "") {
      // a rename: the old and the new path follow as records of their own
      path = counts[i + 2] ?? "";
      i += 2;
    }
    stats.set(path, {
      additions: added === "-" ? null : Number(added),
      deletions: removed === "-" ? null : Number(removed),
    });
  }

  const files: CommitFile[] = [];
  const records = nameStatus.split("\0");
  for (let i = 0; i < records.length; i += 1) {
    const status = records[i] ?? "";
    if (!status) continue;
    const letter = status[0];
    let file: Omit<CommitFile, "additions" | "deletions">;
    if (letter === "R" || letter === "C") {
      const from = records[i + 1] ?? "";
      const path = records[i + 2] ?? "";
      i += 2;
      file = letter === "R" ? { path, from, kind: "renamed" } : { path, kind: "added" };
    } else {
      const path = records[i + 1] ?? "";
      i += 1;
      file = { path, kind: letter === "A" ? "added" : letter === "D" ? "deleted" : "modified" };
    }
    files.push({ ...file, ...(stats.get(file.path) ?? { additions: null, deletions: null }) });
  }
  return files;
}

async function hasHead(cwd: string): Promise<boolean> {
  return git(cwd, ["rev-parse", "--verify", "-q", "HEAD"]).then(
    () => true,
    () => false,
  );
}

/** Searches that read every diff (`code:`) take longer than the usual git timeout. */
const SLOW_SEARCH_TIMEOUT_MS = 60_000;

/** Unpushed commits looked at, at most, to mark the commits of a page. */
const MAX_UNPUSHED = 1000;

/** Local and remote branch names of a repo, and the branch its worktree has checked out. */
export async function listRefs(cwd: string): Promise<RepoRefs> {
  const [refs, current] = await Promise.all([
    git(cwd, ["for-each-ref", "--format=%(refname)%00%(refname:short)", "refs/heads", "refs/remotes"]),
    git(cwd, ["symbolic-ref", "-q", "--short", "HEAD"]).catch(() => ""),
  ]);
  const local: string[] = [];
  const remote: string[] = [];
  for (const line of refs.split("\n")) {
    const [full = "", short = ""] = line.split("\0");
    if (full.startsWith("refs/heads/")) local.push(short);
    // "origin/HEAD" only points at another remote branch
    else if (full.startsWith("refs/remotes/") && !full.endsWith("/HEAD")) remote.push(short);
  }
  return { current: current.trim() || null, local, remote };
}

/**
 * The default branch to compare worktrees with: `known` (from GitHub), else what origin/HEAD names,
 * else main or master. Origin's copy is preferred over the local branch, which may be out of date.
 */
export async function defaultBase(cwd: string, known: string | null): Promise<{ ref: string; name: string } | null> {
  const fromOrigin = (await git(cwd, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]).catch(() => ""))
    .trim()
    .replace(/^origin\//, "");
  const names = [...new Set([known, fromOrigin, "main", "master"].filter((name): name is string => Boolean(name)))];
  for (const name of names) {
    for (const ref of [`refs/remotes/origin/${name}`, `refs/heads/${name}`]) {
      const found = await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).then(
        () => true,
        () => false,
      );
      if (found) return { ref, name };
    }
  }
  return null;
}

/**
 * How many commits the worktree's HEAD has, its newest commit, and how far it is ahead of and
 * behind the default branch (`known`, as GitHub names it, when the board has it). A repo without
 * commits has none.
 */
export async function branchStats(cwd: string, known: string | null): Promise<BranchStats> {
  const none: BranchStats = { commits: 0, last: null, base: null, baseBranch: null, ahead: 0, behind: 0 };
  if (!(await hasHead(cwd))) return none;
  const [count, newest, base] = await Promise.all([
    git(cwd, ["rev-list", "--count", "HEAD"]),
    git(cwd, ["log", "-1", `--format=%s${FIELD}%cI`, "HEAD"]),
    defaultBase(cwd, known),
  ]);
  const commits = Number(count.trim()) || 0;
  const [subject = "", date = ""] = newest.trim().split(FIELD);
  const last = date ? { subject, date } : null;
  if (!base) return { ...none, commits, last };
  // the left side counts the base's own commits, the right side HEAD's
  const [behind = 0, ahead = 0] = (await git(cwd, ["rev-list", "--left-right", "--count", `${base.ref}...HEAD`]))
    .trim()
    .split(/\s+/)
    .map(Number);
  return {
    commits,
    last,
    base: base.ref.replace(/^refs\/(remotes|heads)\//, ""),
    baseBranch: base.name,
    ahead,
    behind,
  };
}

/** The `git log` flags for a search. Each value is one argument, so nothing in it is read as a flag. */
export function searchArgs(query: CommitQuery): { flags: string[]; paths: string[] } {
  const flags: string[] = [];
  if (query.text || query.author) flags.push("--regexp-ignore-case", "--fixed-strings");
  if (query.text) flags.push(`--grep=${query.text}`);
  if (query.author) flags.push(`--author=${query.author}`);
  if (query.code) flags.push(`-S${query.code}`);
  if (query.since) flags.push(`--since=${query.since}`);
  if (query.until) flags.push(`--until=${query.until}`);
  return { flags, paths: query.paths };
}

/** The requested page no longer follows the one the client already has. */
export class CommitHistoryChanged extends Error {
  constructor() {
    super("Commit history changed. Reload history to continue.");
  }
}

/**
 * A page of `limit` commits of the worktree's HEAD, or of `ref` (a branch the repo has, or
 * ALL_BRANCHES), that match `query`, leaving out those on `exclude` (a full ref the server chose,
 * such as the default branch). With `hasRemote`, commits on no remote are marked unpushed.
 * Plain history is in topological order so every child precedes its parents. A query that is a
 * sha gives that one commit, and is searched for in the messages when no commit has it.
 * For later pages, verify the previous page's last commit in the same Git walk.
 */
export async function listCommits(
  cwd: string,
  limit: number,
  hasRemote: boolean,
  { query, ref, exclude, page }: { query?: CommitQuery; ref?: string; exclude?: string; page?: CommitPageStart } = {},
): Promise<CommitLog> {
  if (!(await hasHead(cwd))) {
    if (page) throw new CommitHistoryChanged();
    return { commits: [], more: false };
  }
  let revision = ["HEAD"];
  // not "--all", which also walks the stash and notes, whose commits are on no branch
  if (ref === ALL_BRANCHES) revision = ["--branches", "--remotes", "HEAD"];
  else if (ref) {
    const refs = await listRefs(cwd);
    if (!refs.local.includes(ref) && !refs.remote.includes(ref)) {
      if (page) throw new CommitHistoryChanged();
      throw new Error(`No such branch: ${ref}`);
    }
    revision = ["--end-of-options", ref];
  }
  // a "^ref" is a revision too, so it can follow "--end-of-options"
  if (exclude) revision = [...revision, `^${exclude}`];
  let max = limit + (page ? 2 : 1);
  let flags: string[] = [];
  let paths: string[] = [];
  const sha = query?.sha ? await resolveCommit(cwd, query.sha).catch(() => null) : null;
  if (sha) {
    revision = [sha];
    max = 1;
  } else if (query?.sha) {
    // a number or a word that only looks like a sha, such as a ticket id: search the messages for it
    ({ flags, paths } = searchArgs({ ...query, text: query.sha, sha: null }));
  } else if (query && !isEmptyQuery(query)) {
    ({ flags, paths } = searchArgs(query));
  }
  const [log, unpushed] = await Promise.all([
    git(
      cwd,
      [
        "log",
        ...(!query || isEmptyQuery(query) ? ["--topo-order"] : []),
        `--format=${LOG_FORMAT}`,
        "--shortstat",
        "-M",
        // a merge counts what it changed against its first parent, as the commit view shows it
        "--diff-merges=first-parent",
        `--max-count=${max}`,
        ...(page ? [`--skip=${page.offset - 1}`] : []),
        ...flags,
        ...revision,
        "--",
        ...paths,
      ],
      { timeout: query?.code ? SLOW_SEARCH_TIMEOUT_MS : undefined, env: LITERAL_ENV },
    ),
    hasRemote
      ? // "--not --remotes" before the revision, which may end the options with "--end-of-options"
        git(cwd, ["rev-list", `--max-count=${MAX_UNPUSHED}`, "--not", "--remotes", "--not", ...revision]).then(
          (out) => new Set(out.split("\n").filter(Boolean)),
        )
      : new Set<string>(),
  ]);
  const commits = parseLog(log).map((commit) => ({ ...commit, unpushed: unpushed.has(commit.sha) }));
  if (page && commits.shift()?.sha !== page.after) throw new CommitHistoryChanged();
  return { commits: commits.slice(0, limit), more: commits.length > limit };
}

/** The full sha of a commit named by a hex sha, or an error. Never a ref name or a revision expression. */
async function resolveCommit(cwd: string, sha: string): Promise<string> {
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new Error(`Not a commit sha: ${sha}`);
  const full = await git(cwd, ["rev-parse", "--verify", "-q", "--end-of-options", `${sha}^{commit}`]).catch(() => "");
  if (!full.trim()) throw new Error(`No such commit: ${sha}`);
  return full.trim();
}

/** What a commit is compared with: its first parent, or the empty tree for a root commit. */
async function baseOf(cwd: string, parents: string[]): Promise<string> {
  return parents[0] ?? (await git(cwd, ["hash-object", "-t", "tree", "/dev/null"])).trim();
}

/** Files changed between two resolved commits or trees. */
export async function changedFiles(cwd: string, base: string, sha: string): Promise<CommitFile[]> {
  const [nameStatus, numstat] = await Promise.all([
    git(cwd, ["diff", "--name-status", "-z", "-M", base, sha]),
    git(cwd, ["diff", "--numstat", "-z", "-M", base, sha]),
  ]);
  return parseCommitFiles(nameStatus, numstat);
}

/** One commit in full, with the files it changed compared with its first parent. */
export async function commitDetail(cwd: string, sha: string): Promise<CommitDetail> {
  const full = await resolveCommit(cwd, sha);
  const fields = (await git(cwd, ["show", "-s", `--format=${SHOW_FORMAT}`, full])).split(FIELD);
  const [, shortSha = "", author = "", authorEmail = "", date = "", parentList = "", refs = "", subject = ""] = fields;
  const [committer = "", committerEmail = "", committedAt = ""] = fields.slice(8, 11);
  const parents = parentList.split(" ").filter(Boolean);
  return {
    sha: full,
    shortSha,
    subject,
    author,
    authorEmail,
    date,
    parents,
    refs: refs.split(", ").filter(Boolean),
    // the body is last, so a separator inside it cannot shift the other fields
    body: fields.slice(11).join(FIELD).trim(),
    committer,
    committerEmail,
    committedAt,
    files: await changedFiles(cwd, await baseOf(cwd, parents), full),
  };
}

/**
 * One file a commit changed, with the trees it is compared between: its first parent, or the
 * commit `against` when given (the start of a range of commits). The file must be one the
 * comparison lists.
 */
async function commitChange(
  cwd: string,
  sha: string,
  file: string,
  against?: string,
): Promise<{ base: string; full: string; change: CommitFile }> {
  const full = await resolveCommit(cwd, sha);
  let base: string;
  if (against) base = await resolveCommit(cwd, against);
  else {
    const parents = (await git(cwd, ["show", "-s", "--format=%P", full])).trim().split(" ").filter(Boolean);
    base = await baseOf(cwd, parents);
  }
  const change = (await changedFiles(cwd, base, full)).find((entry) => entry.path === file);
  if (!change) throw new Error(`Not a file of this commit: ${file}`);
  return { base, full, change };
}

/**
 * The diff of one file a commit changed, compared with its first parent or with the commit
 * `against`. The file must be one the comparison lists.
 */
export async function commitFileDiff(cwd: string, sha: string, file: string, against?: string): Promise<string> {
  const { base, full, change } = await commitChange(cwd, sha, file, against);
  const paths = change.from ? [change.from, file] : [file];
  return git(cwd, ["diff", "--no-color", "--no-ext-diff", "-M", base, full, "--", ...paths], { env: LITERAL_ENV });
}

/** A file that does not exist on the side asked for, such as the "before" of an added file. */
export class MissingFile extends Error {}

/** The bytes of a picture at a commit (`rev:path`), refusing anything that is not a picture or is too large. */
export async function readBlob(cwd: string, rev: string, file: string): Promise<Buffer> {
  if (!blobType(file)) throw new Error(`Not a file the diff can show: ${file}`);
  const object = `${rev}:${file}`;
  const size = await git(cwd, ["cat-file", "-s", object]).catch(() => null);
  if (size === null) throw new MissingFile(`${file} does not exist at ${rev.slice(0, 7)}`);
  if (Number(size) > MAX_BLOB_BYTES) throw new Error(`${file} is larger than ${MAX_BLOB_BYTES / 1024 / 1024} MB`);
  return gitBytes(cwd, ["cat-file", "blob", object], MAX_BLOB_BYTES + 1);
}

/**
 * A picture or rich text file a commit changed, as it was before the commit (at its first parent or at `against`,
 * under its old name if renamed) or after it. The file must be one the comparison lists.
 */
export async function commitBlob(
  cwd: string,
  sha: string,
  file: string,
  side: "before" | "after",
  against?: string,
): Promise<Buffer> {
  const { base, full, change } = await commitChange(cwd, sha, file, against);
  if (side === "before" && change.kind === "added") throw new MissingFile(`${file} was added by this commit`);
  if (side === "after" && change.kind === "deleted") throw new MissingFile(`${file} was deleted by this commit`);
  return side === "before" ? readBlob(cwd, base, change.from ?? file) : readBlob(cwd, full, file);
}

/** Commits listed at most for a range, as in a pull request. */
export const MAX_RANGE_COMMITS = 250;

/** The commit where `ref` and `head` part, or null when they share no history. */
export async function mergeBase(cwd: string, ref: string, head: string): Promise<string | null> {
  const base = await git(cwd, ["merge-base", "--end-of-options", ref, head]).catch(() => "");
  return base.trim() || null;
}

/**
 * The commits of `base..head` (both full shas), newest first, and the files they changed
 * together, as a pull request from `head` into a branch at `base` would show them.
 */
export async function rangeLog(
  cwd: string,
  base: string,
  head: string,
): Promise<{ commits: CommitSummary[]; more: boolean; files: CommitFile[] }> {
  const [from, to] = await Promise.all([resolveCommit(cwd, base), resolveCommit(cwd, head)]);
  const [log, files] = await Promise.all([
    git(cwd, [
      "log",
      `--format=${LOG_FORMAT}`,
      "--shortstat",
      "-M",
      "--diff-merges=first-parent",
      `--max-count=${MAX_RANGE_COMMITS + 1}`,
      `${from}..${to}`,
    ]),
    changedFiles(cwd, from, to),
  ]);
  const commits = parseLog(log);
  return { commits: commits.slice(0, MAX_RANGE_COMMITS), more: commits.length > MAX_RANGE_COMMITS, files };
}

/** The whole messages of the commits of `base..head`, oldest first, for an AI draft. */
export async function rangeMessages(cwd: string, base: string, head: string): Promise<string[]> {
  const [from, to] = await Promise.all([resolveCommit(cwd, base), resolveCommit(cwd, head)]);
  const out = await git(cwd, [
    "log",
    "--reverse",
    "--format=%x1e%B",
    `--max-count=${MAX_RANGE_COMMITS}`,
    `${from}..${to}`,
  ]);
  return out
    .split(RECORD)
    .map((message) => message.trim())
    .filter(Boolean);
}

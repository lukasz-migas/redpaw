/**
 * Read-only commit history of a worktree: the newest commits of its branch, one commit with the
 * files it changed, and the diff of one of those files. Nothing here writes to the clone.
 */

import type { CommitDetail, CommitFile, CommitLog, CommitSummary } from "../shared/types.ts";
import { git } from "./git.ts";

/** Separators git puts between fields and between records; they never occur in names or refs. */
const FIELD = "\x1f";
const RECORD = "\x1e";

/** Each record starts with RECORD, so the `--shortstat` line git writes after it stays in the same record. */
const LOG_FORMAT = `%x1e${["%H", "%h", "%an", "%ae", "%aI", "%P", "%D", "%s"].join("%x1f")}`;
const SHORTSTAT = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/;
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
      const stat = SHORTSTAT.exec(newline === -1 ? "" : record.slice(newline));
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
        fileCount: Number(stat?.[1] ?? 0),
        additions: Number(stat?.[2] ?? 0),
        deletions: Number(stat?.[3] ?? 0),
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

/**
 * The newest `limit` commits of the worktree's HEAD. With `hasRemote`, commits on no remote are
 * marked unpushed. A repo without commits has an empty history.
 */
export async function listCommits(cwd: string, limit: number, hasRemote: boolean): Promise<CommitLog> {
  if (!(await hasHead(cwd))) return { commits: [], more: false };
  const [log, unpushed] = await Promise.all([
    git(cwd, [
      "log",
      `--format=${LOG_FORMAT}`,
      "--shortstat",
      "-M",
      // a merge counts what it changed against its first parent, as the commit view shows it
      "--diff-merges=first-parent",
      `--max-count=${limit + 1}`,
      "HEAD",
      "--",
    ]),
    hasRemote
      ? git(cwd, ["rev-list", `--max-count=${limit + 1}`, "HEAD", "--not", "--remotes"]).then(
          (out) => new Set(out.split("\n").filter(Boolean)),
        )
      : new Set<string>(),
  ]);
  const commits = parseLog(log).map((commit) => ({ ...commit, unpushed: unpushed.has(commit.sha) }));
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

async function changedFiles(cwd: string, base: string, sha: string): Promise<CommitFile[]> {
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

/** The diff of one file a commit changed, compared with its first parent. The file must be one the commit lists. */
export async function commitFileDiff(cwd: string, sha: string, file: string): Promise<string> {
  const full = await resolveCommit(cwd, sha);
  const parents = (await git(cwd, ["show", "-s", "--format=%P", full])).trim().split(" ").filter(Boolean);
  const base = await baseOf(cwd, parents);
  const change = (await changedFiles(cwd, base, full)).find((entry) => entry.path === file);
  if (!change) throw new Error(`Not a file of this commit: ${file}`);
  const paths = change.from ? [change.from, file] : [file];
  return git(cwd, ["diff", "--no-color", "--no-ext-diff", "-M", base, full, "--", ...paths], { env: LITERAL_ENV });
}

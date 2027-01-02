/** Pure functions that turn a snapshot into what the board displays. */

import type {
  AttentionFilter,
  InboxItem,
  IssueSummary,
  LocalRepo,
  PullSummary,
  RemoteRepo,
  Snapshot,
  WorktreeState,
} from "./types.ts";

/** One row of the board: a local clone, its GitHub side, or both. */
export interface RepoRow {
  /** Stable key, also used for hiding: lower-cased slug, or the path for local-only repos. */
  key: string;
  name: string;
  /** GitHub owner, or "local" for repos without a GitHub origin. */
  owner: string;
  local: LocalRepo | null;
  remote: RemoteRepo | null;
}

/** Row key of a local clone: lower-cased slug, or the path when it has no GitHub origin. */
export function localKey(local: Pick<LocalRepo, "path" | "slug">): string {
  return local.slug?.toLowerCase() ?? local.path;
}

/**
 * The key under which `remote` holds the repo `slug`. A repo renamed or moved on GitHub stays under
 * the name its clone or the settings use, while GitHub answers with the new one; both find it. The
 * lower-cased slug when the repo is not there.
 */
export function remoteKey(remote: Record<string, RemoteRepo>, slug: string): string {
  const key = slug.toLowerCase();
  if (remote[key]) return key;
  return Object.keys(remote).find((other) => remote[other]?.slug?.toLowerCase() === key) ?? key;
}

/** Whether two slugs name the same repo, one of them perhaps its name before it was renamed or moved on GitHub. */
export function sameRepo(remote: Record<string, RemoteRepo>, a: string | null | undefined, b: string): boolean {
  const name = (slug: string) => (remote[remoteKey(remote, slug)]?.slug ?? slug).toLowerCase();
  return !!a && name(a) === name(b);
}

/** The row with the key `key`, otherwise the one GitHub now gives that name (see `remoteKey`). */
export function findRow(rows: readonly RepoRow[], key: string | null): RepoRow | null {
  const wanted = key?.toLowerCase();
  return (
    rows.find((row) => row.key === key) ??
    rows.find((row) => row.key === wanted) ??
    rows.find((row) => wanted !== undefined && row.remote?.slug.toLowerCase() === wanted) ??
    null
  );
}

/** The lower-cased names of a row's repo: its key, and the name GitHub now gives it, which differs after a rename. */
export function namesOf({ key, remote }: RepoRow): string[] {
  return [key, remote?.slug.toLowerCase() ?? key];
}

/** One readable worktree of each clone, which names that clone; a repo row can hold several clones. */
export function clonePaths(local: LocalRepo): string[] {
  return [
    ...new Map(
      local.worktrees
        .filter((worktree) => !worktree.error && (worktree.clone || !local.error))
        .map((worktree) => [worktree.clone ?? "", worktree.path]),
    ).values(),
  ];
}

/** The read failure of the main path a clone-level Git action uses, if any. */
export function mainReadError(clone: LocalRepo): string | undefined {
  return clone.error ?? clone.worktrees.find((worktree) => worktree.path === clone.path)?.error;
}

/** Main paths of the readable clones that can host a new worktree. */
export function worktreeClonePaths(local: LocalRepo): string[] {
  const primary = local.error ? [] : [local.path];
  const paths = new Set([...primary, ...local.worktrees.flatMap(({ clone }) => clone ?? [])]);
  return [...paths].filter((path) => !local.worktrees.some((tree) => tree.path === path && tree.error));
}

/** Id of a pinned workflow: one workflow on one branch of one repo, whatever the slug's case. */
export function pinId(slug: string, workflowId: number, branch: string): string {
  return `${slug.toLowerCase()}#${workflowId}#${branch}`;
}

const GITHUB_ADDRESS =
  /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/?#].*)?$/i;

/**
 * The "owner/name" a user typed or pasted: the slug itself, or any github.com address of the repo
 * (web page, clone URL, SSH remote). Null for anything else.
 */
export function slugFromInput(value: string): string | null {
  const text = value.trim();
  if (/^[\w.-]+\/[\w.-]+$/.test(text)) return text;
  const match = GITHUB_ADDRESS.exec(text);
  return match ? `${match[1]}/${match[2]}` : null;
}

/**
 * Join local clones and GitHub repos into rows, sorted by owner then name. A second clone of the
 * same GitHub repo joins the row of the first, its worktrees marked with the clone they belong to.
 */
export function buildRows(snapshot: Pick<Snapshot, "local" | "remote">): RepoRow[] {
  const rows = new Map<string, RepoRow>();
  for (const local of snapshot.local) {
    const key = localKey(local);
    const existing = rows.get(key);
    if (existing?.local) {
      const others = local.worktrees.map((worktree) => ({ ...worktree, clone: local.path }));
      existing.local = { ...existing.local, worktrees: [...existing.local.worktrees, ...others] };
      continue;
    }
    rows.set(key, {
      key,
      name: local.slug?.split("/")[1] ?? local.name,
      owner: local.slug?.split("/")[0] ?? "local",
      local,
      remote: snapshot.remote[key] ?? null,
    });
  }
  for (const [key, remote] of Object.entries(snapshot.remote)) {
    if (rows.has(key)) continue;
    const [owner = "", name = ""] = remote.slug.split("/");
    rows.set(key, { key, name, owner, local: null, remote });
  }
  return [...rows.values()].sort((a, b) => a.owner.localeCompare(b.owner) || a.name.localeCompare(b.name));
}

/** True when two values hold the same data: the same object, or equal as JSON. */
function sameData(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/**
 * `next` with every row whose clone and GitHub data equal those of the row of the same key in
 * `previous` replaced by that row, so the page can skip re-rendering it; `previous` itself when every
 * row is kept, in the same order. The page's query cache keeps unchanged clones and GitHub repos the
 * same objects, so the JSON comparison runs mostly for rows that did change, and for repos cloned
 * twice, whose row `buildRows` merges anew each time.
 */
export function reuseRows(previous: RepoRow[], next: RepoRow[]): RepoRow[] {
  const before = new Map(previous.map((row) => [row.key, row]));
  let unchanged = previous.length === next.length;
  const merged = next.map((row, index) => {
    const old = before.get(row.key);
    const kept = old && sameData(old.local, row.local) && sameData(old.remote, row.remote) ? old : row;
    if (kept !== previous[index]) unchanged = false;
    return kept;
  });
  return unchanged ? previous : merged;
}

/**
 * Where a new worktree for `branch` goes: a folder next to the main clone, `<clone>-<branch>`, with
 * a `/` of the branch turned into `-` (ADR 0017). Shared so the page shows the folder the server makes.
 */
export function worktreeDir(clone: string, branch: string): string {
  return `${clone.replace(/[/\\]+$/, "")}-${branch.replaceAll("/", "-")}`;
}

/** True when a worktree holds work that exists nowhere else. */
export function hasLocalWork(worktree: WorktreeState): boolean {
  return worktree.changed > 0 || worktree.untracked > 0 || worktree.conflicted > 0 || worktree.ahead > 0;
}

/** True when a worktree has changes the commit dialogs can commit: no conflicts and no read error. */
export function canCommit(worktree: WorktreeState): boolean {
  return !worktree.error && worktree.conflicted === 0 && worktree.changed + worktree.untracked > 0;
}

/** The name of the commit-in-several-worktrees action, by how many repos and worktrees it covers. */
export function commitManyLabel(repos: number, worktrees: number): string {
  if (worktrees <= 1) return "Commit changes";
  return repos > 1 ? "Commit in several repositories" : "Commit in several worktrees";
}

/**
 * True when a pull request could be opened from a worktree: it is on a branch with commits that is
 * not the default branch, the repo has a remote and is on GitHub, and no open pull request (of
 * those the board knows) comes from that branch.
 */
export function canOpenPull(local: LocalRepo, worktree: WorktreeState, remote: RemoteRepo | null): boolean {
  const { branch } = worktree;
  if (!branch || !worktree.head || worktree.error || !local.origin || !remote || remote.error) return false;
  return branch !== remote.defaultBranch && !remote.pulls.some((pull) => pull.headRef === branch);
}

/** Totals across every worktree of a repo. */
export function localTotals(local: LocalRepo): {
  changed: number;
  untracked: number;
  ahead: number;
  behind: number;
  busyWorktrees: number;
} {
  const totals = { changed: 0, untracked: 0, ahead: 0, behind: 0, busyWorktrees: 0 };
  for (const worktree of local.worktrees) {
    totals.changed += worktree.changed + worktree.conflicted;
    totals.untracked += worktree.untracked;
    totals.ahead += worktree.ahead;
    totals.behind += worktree.behind;
    if (hasLocalWork(worktree)) totals.busyWorktrees += 1;
  }
  return totals;
}

export interface Attention {
  /** Repos whose default branch has failing checks. */
  failingCi: RepoRow[];
  /** PRs by other people waiting for the viewer's review. */
  reviewRequested: { row: RepoRow; pull: PullSummary }[];
  /** The viewer's own PRs, without drafts. */
  myPulls: { row: RepoRow; pull: PullSummary }[];
  /** Open issues of every repo, most recently updated first (each repo's list is capped). */
  issues: { row: RepoRow; issue: IssueSummary }[];
  /** Repos with uncommitted or unpushed work in any worktree. */
  localWork: RepoRow[];
  /** The viewer's inbox (see Snapshot), in the repos of the rows only. */
  inbox: { row: RepoRow; item: InboxItem }[];
}

/** Whether checks ended badly. */
export function isFailing(state: PullSummary["checks"]): boolean {
  return state === "FAILURE" || state === "ERROR";
}

/**
 * Work out what needs the viewer's attention. Rows are expected to be already filtered; inbox items
 * of repos that are not among them are left out.
 */
export function buildAttention(rows: RepoRow[], viewer: string | null, inbox: InboxItem[] = []): Attention {
  const me = viewer?.toLowerCase() ?? null;
  const attention: Attention = {
    failingCi: [],
    reviewRequested: [],
    myPulls: [],
    issues: [],
    localWork: [],
    inbox: [],
  };
  // by GitHub's name too, which is the one an item has when its repo was renamed
  const byKey = new Map(rows.map((row) => [row.remote?.slug.toLowerCase() ?? row.key, row]));
  for (const row of rows) byKey.set(row.key, row);
  for (const item of inbox) {
    const row = byKey.get(item.slug.toLowerCase());
    if (row) attention.inbox.push({ row, item });
  }
  for (const row of rows) {
    if (row.local?.worktrees.some(hasLocalWork)) attention.localWork.push(row);
    const remote = row.remote;
    if (!remote) continue;
    if (isFailing(remote.defaultBranchChecks)) attention.failingCi.push(row);
    for (const issue of remote.issues) attention.issues.push({ row, issue });
    if (!me) continue;
    for (const pull of remote.pulls) {
      if (pull.author?.toLowerCase() === me) {
        if (!pull.isDraft) attention.myPulls.push({ row, pull });
      } else if (pull.reviewRequested.some((login) => login.toLowerCase() === me)) {
        attention.reviewRequested.push({ row, pull });
      }
    }
  }
  // ISO dates sort as text
  attention.issues.sort((a, b) => b.issue.updatedAt.localeCompare(a.issue.updatedAt));
  return attention;
}

/** True when the viewer has not seen an inbox item since it last changed. */
export function isUnseen(item: InboxItem, seen: Record<string, string>): boolean {
  const at = seen[item.url];
  return !at || Date.parse(at) < Date.parse(item.updatedAt);
}

/** What a filter of the attention tab picks: the repos, inbox reasons and unseen state to show. */
export type AttentionScope = Omit<AttentionFilter, "name">;

/**
 * Whether a worktree has a pull request's branch checked out at its head on GitHub, `headSha`. The
 * name alone is not enough: a pull request from a fork may have a branch named like a local one.
 */
export function atPullHead(worktree: Pick<WorktreeState, "branch" | "head">, branch: string, headSha: string): boolean {
  return (
    worktree.branch === branch && worktree.head !== null && worktree.head !== "" && headSha.startsWith(worktree.head)
  );
}

/** Days without activity after which a pull request waiting for review says how long. */
const REVIEW_WAIT_DAYS = 2;
const DAY_MS = 86_400_000;

/** Something one of the viewer's open pull requests waits on, for its row (issue #106). */
export interface PullNudge {
  /** `warn` asks the viewer to act; `info` only tells. */
  tone: "warn" | "info";
  text: string;
  /** More on it, for a tooltip. */
  detail: string;
}

/**
 * What one of the viewer's open pull requests waits on, beyond what its row already shows (checks,
 * conflicts, the review decision): how far behind its base it is (`behind`, null while not known),
 * that it was approved but not merged, or that it waits for a review, with for how long once that
 * is REVIEW_WAIT_DAYS or more. GitHub keeps no date for a review request, so the wait counts from the
 * last activity on the pull request. Nothing for a draft. `merging`: redpaw waits to merge it when
 * green, so being approved but not merged needs no nudge.
 */
export function pullNudges(pull: PullSummary, behind: number | null, now: number, merging = false): PullNudge[] {
  if (pull.isDraft) return [];
  const nudges: PullNudge[] = [];
  if (behind !== null && behind > 0) {
    nudges.push({
      tone: "info",
      text: `${behind} behind ${pull.baseRef}`,
      detail: `${behind} ${behind === 1 ? "commit" : "commits"} on ${pull.baseRef} are not in this branch yet`,
    });
  }
  const green = pull.checks === "SUCCESS" || pull.checks === null;
  if (pull.reviewDecision === "APPROVED" && green && pull.mergeable !== "CONFLICTING" && !pull.autoMerge && !merging) {
    nudges.push({
      tone: "warn",
      text: "approved, not merged",
      detail: "Approved and its checks pass; it can be merged",
    });
  }
  const waiting =
    pull.reviewDecision === "REVIEW_REQUIRED" || (pull.reviewDecision === null && pull.reviewRequested.length > 0);
  if (waiting) {
    const days = Math.floor((now - Date.parse(pull.updatedAt)) / DAY_MS);
    const long = days >= REVIEW_WAIT_DAYS;
    nudges.push({
      tone: long ? "warn" : "info",
      text: long ? `waiting ${days} days for review` : "waiting for review",
      detail:
        pull.reviewRequested.length > 0
          ? `Review asked of ${pull.reviewRequested.join(", ")}; no activity on it for ${days} ${days === 1 ? "day" : "days"}`
          : `It needs a review; no activity on it for ${days} ${days === 1 ? "day" : "days"}`,
    });
  }
  return nudges;
}

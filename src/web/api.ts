/** Client for the local API: live snapshot over server-sent events, config, pin picker data. */

import {
  type InfiniteData,
  keepPreviousData,
  type QueryClient,
  type QueryFunctionContext,
  type UseInfiniteQueryResult,
  type UseQueryResult,
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { ActionCategory, ActionDetail, ActionPage, ActionType, OperationsPage } from "../shared/actions.ts";
import type { CommitFailures } from "../shared/ci.ts";
import type { CommitHistory, GitHubHistory } from "../shared/insights.ts";
import type { FollowUpCommit } from "../shared/pullFollowUp.ts";
import type { ReleaseDraftStatus, ReleaseLinkState } from "../shared/releases.ts";
import { applyPatch, type SnapshotPatch } from "../shared/snapshotPatch.ts";
import type {
  Activity,
  AiStatus,
  AttemptComparison,
  BranchStats,
  BulkEvent,
  BulkResult,
  CacheStats,
  Collision,
  CommitCheckout,
  CommitDetail,
  CommitLog,
  CommitPageStart,
  CommitRemote,
  Config,
  DepUpdates,
  FileChange,
  FolderSuggestion,
  ForgottenRepo,
  FoundIssue,
  FoundPull,
  GitHubUsage,
  GreenMerge,
  HealthBranchRules,
  InboxItem,
  IssueFilters,
  IssueLookup,
  IssueOptions,
  JobReport,
  Mention,
  MergeMethod,
  MergePreview,
  PruneList,
  PullChanges,
  PullConflicts,
  PullDetail,
  PullFilters,
  PullPlan,
  QueueMark,
  ReleaseRepo,
  ReleaseRun,
  RemotePruneCandidate,
  RemoteStatus,
  RepoCommitMatches,
  RepoHealth,
  RepoRefs,
  RepoRun,
  RetryItem,
  RootStatus,
  RunDetail,
  SearchFilters,
  SearchPage,
  Session,
  SetupTools,
  Snapshot,
  StackPlan,
  StashDiff,
  StashPreview,
  Summary,
  SummaryKind,
  TestReport,
  Workflow,
  WorktreeState,
} from "../shared/types.ts";
import { describeRetry, MERGE_BATCH_LIMIT } from "../shared/types.ts";
import type { DriftBoard, DriftTarget } from "../shared/versionDrift.ts";
import type { WorkflowDispatchPlan } from "../shared/workflowDispatch.ts";
import {
  invalidateSearches,
  mergedPull,
  refreshRepoSearches,
  SEARCH_INDEX_DELAY_MS,
  searchesChanged,
} from "./searchCache.ts";
import { errorMessage, finishSteps, type Outcome, showProgress, showToast, timeOfDay, tracked } from "./toast.ts";

type RequestFailure = { error?: string; step?: "commit" | "push" | "pull"; localCommit?: CommitCheckout };

/** The error of a request the server answered with a failure, with its HTTP status. */
export class RequestError extends Error {
  readonly status: number;
  readonly step: RequestFailure["step"];
  readonly localCommit: CommitCheckout | undefined;

  constructor(message: string, status: number, failure?: RequestFailure | null) {
    super(message);
    this.status = status;
    this.step = failure?.step;
    this.localCommit = failure?.localCommit;
  }
}

/** The error of a failed answer: the server's message, else its status. */
function requestError(response: Response, body: RequestFailure | null): RequestError {
  return new RequestError(body?.error ?? `${response.status} ${response.statusText}`, response.status, body);
}

async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const body = await response.json().catch(() => null);
  if (!response.ok) throw requestError(response, body);
  return body as T;
}

/** POST a JSON body to the local API. Rejects with the server's error message. */
export function post<T = unknown>(url: string, body: unknown): Promise<T> {
  return json<T>(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/**
 * POST a JSON body to an endpoint that answers with JSON lines, calling `onLine` with each line as
 * it arrives. Rejects with the server's error message when the request is refused.
 */
export async function postLines<T>(url: string, body: unknown, onLine: (line: T) => void): Promise<void> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok || !response.body) throw requestError(response, await response.json().catch(() => null));
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const lines = (pending + value).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) onLine(JSON.parse(line) as T);
  }
  if (pending.trim()) onLine(JSON.parse(pending) as T);
}

/** Query options for changed and untracked files, keyed by worktree and revision. */
export function changesQuery(path: string | null, stamp = "") {
  return {
    queryKey: ["changes", path, stamp],
    queryFn: ({ signal }: QueryFunctionContext) =>
      json<FileChange[]>(`/api/git/changes?path=${encodeURIComponent(path ?? "")}`, { signal }),
    enabled: path !== null,
  };
}

/** Changed and untracked files of a worktree, refreshed when `stamp` changes. */
export function useChanges(path: string | null, stamp = "") {
  return useQuery({
    ...changesQuery(path, stamp),
    placeholderData: (previous, query) => (query?.queryKey[1] === path ? previous : undefined),
  });
}

/** The diff of one changed file of a worktree, against HEAD. */
export function useFileDiff(path: string, file: string | null, stamp = "") {
  return useQuery({
    queryKey: ["file-diff", path, file, stamp],
    queryFn: () =>
      json<{ patch: string }>(`/api/git/diff?path=${encodeURIComponent(path)}&file=${encodeURIComponent(file ?? "")}`),
    enabled: file !== null,
  });
}

/**
 * Pages of a worktree's history or search results, starting over when its HEAD or filters change.
 */
export function useCommits(path: string | null, limit: number, stamp = "", q = "", ref = "", branchOnly = false) {
  const client = useQueryClient();
  const queryKey = ["commits", path, limit, stamp, q, ref, branchOnly];
  const log = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam, signal }) => {
      const query = new URLSearchParams({ path: path ?? "", limit: String(limit), q, ref });
      if (branchOnly) query.set("branchOnly", "1");
      if (pageParam) {
        query.set("offset", String(pageParam.offset));
        query.set("after", pageParam.after);
      }
      return json<CommitLog>(`/api/git/commits?${query}`, { signal });
    },
    initialPageParam: null as CommitPageStart | null,
    getNextPageParam: (last, _pages, start) => {
      const after = last.commits.at(-1)?.sha;
      return last.more && after ? { offset: (start?.offset ?? 0) + last.commits.length, after } : undefined;
    },
    enabled: path !== null,
    retry: (count, error) => count < 1 && !(error instanceof RequestError && error.status === 409),
    staleTime: 60_000,
  });
  return { log, restart: () => client.resetQueries({ queryKey, exact: true }) };
}

/** Branch names of a worktree's repo, for the branch picker of the commits tab. */
export function useRefs(path: string | null, stamp = "") {
  return useQuery({
    queryKey: ["refs", path, stamp],
    queryFn: () => json<RepoRefs>(`/api/git/refs?path=${encodeURIComponent(path ?? "")}`),
    enabled: path !== null,
    staleTime: 60_000,
  });
}

/** Starting refs for a new worktree in the chosen clone. */
export function useWorktreeRefs(path: string | null) {
  return useQuery({
    queryKey: ["worktree-refs", path],
    queryFn: () => json<{ refs: string[] }>(`/api/git/worktree-refs?path=${encodeURIComponent(path ?? "")}`),
    enabled: path !== null,
  });
}

/** The query of a worktree's commit count, newest commit and comparison with the default branch. */
function branchStatsQuery(worktree: WorktreeState | null) {
  // read again when HEAD or its upstream counts move; a fetch of origin invalidates it as well
  const path = worktree && !worktree.error && worktree.head ? worktree.path : null;
  return {
    queryKey: ["branch-stats", path, worktree ? `${worktree.head}:${worktree.ahead}:${worktree.behind}` : ""],
    queryFn: () => json<BranchStats>(`/api/git/branch-stats?path=${encodeURIComponent(path ?? "")}`),
    enabled: path !== null,
    staleTime: 30_000,
  };
}

/**
 * For each check, whether the clone at `path` has the commit `sha`, by path; a clone not asked
 * about (`sha` null) or not answered yet is missing. `stamp` changes when a fetch may have brought
 * the commit, so it is asked again then.
 */
export function useHasCommits(checks: { path: string; sha: string | null; stamp: string }[]): Map<string, boolean> {
  const results = useQueries({
    queries: checks.map(({ path, sha, stamp }) => ({
      queryKey: ["has-commit", path, sha, stamp],
      queryFn: () => json<{ known: boolean }>(`/api/git/has-commit?${new URLSearchParams({ path, sha: sha ?? "" })}`),
      enabled: sha !== null,
      staleTime: Number.POSITIVE_INFINITY,
    })),
  });
  return new Map(
    checks.flatMap(({ path }, index) => {
      const data = results[index]?.data;
      return data ? [[path, data.known] as const] : [];
    }),
  );
}

/** Commit count, newest commit and comparison with the default branch of one worktree. */
export function useBranchStats(worktree: WorktreeState | null) {
  return useQuery(branchStatsQuery(worktree));
}

/** The same for every worktree of a repo, by path; a worktree not read yet is missing. */
export function useBranchStatsOf(worktrees: WorktreeState[]): Map<string, BranchStats> {
  const results = useQueries({ queries: worktrees.map(branchStatsQuery) });
  return new Map(
    worktrees.flatMap((worktree, index) => {
      const data = results[index]?.data;
      return data ? [[worktree.path, data] as const] : [];
    }),
  );
}

/** Commits that match a search in every repo on the board; nothing while `q` is empty. */
export function useCommitSearch(q: string) {
  return useQuery({
    queryKey: ["commit-search", q],
    queryFn: () => json<RepoCommitMatches[]>(`/api/search/commits?q=${encodeURIComponent(q)}`),
    enabled: q.trim() !== "",
    staleTime: 30_000,
    placeholderData: (previous) => previous,
  });
}

/**
 * Address of a picture or rich text file of a worktree: before or after a commit changed it (compared with `base`
 * when given), or (without `sha`) in HEAD or on disk.
 */
export function worktreeBlobUrl(
  path: string,
  file: string,
  side: "before" | "after",
  sha?: string,
  stamp = "",
  base?: string,
): string {
  const query = new URLSearchParams({ path, file, side, ...(sha ? { sha } : { v: stamp }), ...(base ? { base } : {}) });
  return `/api/git/blob?${query}`;
}

/**
 * Address of a picture or rich text file a pull request changed, before or after. `head` is the
 * pull request's head commit, so a push gives a new address instead of an old cached file. With
 * `base`, the before side is read at that commit and the after side at `head`, in place of the
 * pull request's merge base and head; a null `base` is for a commit with no parent. `baseRef`, the
 * branch it goes into, gives a new address when that is changed, as the merge base may be another.
 */
export function pullBlobUrl(
  slug: string,
  number: number,
  head: string,
  file: string,
  from: string | null,
  side: "before" | "after",
  base?: string | null,
  baseRef = "",
): string {
  const query = new URLSearchParams({
    slug,
    number: String(number),
    head,
    file,
    side,
    ...(from ? { from } : {}),
    ...(base !== undefined ? { base: base ?? "none" } : baseRef ? { baseRef } : {}),
  });
  return `/api/pull/blob?${query}`;
}

/** Address of the text of a changed file of any kind, up to a smaller size; takes what `pullBlobUrl` does. */
export function pullTextUrl(...file: Parameters<typeof pullBlobUrl>): string {
  return pullBlobUrl(...file).replace("/blob?", "/text?");
}

/** The text at an address of this server, or null when the file does not exist there (404). */
export async function readText(url: string): Promise<string | null> {
  const response = await fetch(url);
  if (response.status === 404) return null;
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error ?? `${response.status} ${response.statusText}`);
  }
  return response.text();
}

/** Open a file of a worktree at a line, in the editor chosen in the settings. */
export function openAtLine(path: string, file: string, line: number): Promise<unknown> {
  return post("/api/open-file", { path, file, line });
}

/** Commits asked about per request, which keeps the address short. */
const COMMITS_PER_REQUEST = 50;

/**
 * The check state and pull requests of pushed commits of a repo on GitHub, by full sha. Asked in
 * groups, each read again every 30 seconds while one of its commits still has checks running.
 */
export function useCommitRemote(slug: string | null, shas: string[]): Record<string, CommitRemote> {
  const groups: string[][] = [];
  for (let i = 0; i < shas.length; i += COMMITS_PER_REQUEST) groups.push(shas.slice(i, i + COMMITS_PER_REQUEST));
  return useQueries({
    queries: groups.map((group) => ({
      queryKey: ["commit-info", slug?.toLowerCase(), group],
      queryFn: () =>
        json<Record<string, CommitRemote>>(
          `/api/commit-info?slug=${encodeURIComponent(slug ?? "")}&shas=${group.join(",")}`,
        ),
      enabled: slug !== null,
      staleTime: 60_000,
      refetchInterval: (query: { state: { data?: Record<string, CommitRemote> } }) =>
        Object.values(query.state.data ?? {}).some(({ checks }) => checks === "PENDING" || checks === "EXPECTED")
          ? 30_000
          : false,
    })),
    combine: (results) => Object.assign({}, ...results.map((result) => result.data ?? {})),
  });
}

/** One commit in full. A commit never changes, so it is read once. */
export function useCommit(path: string, sha: string) {
  return useQuery({
    queryKey: ["commit", path, sha],
    queryFn: () => json<CommitDetail>(`/api/git/commit?path=${encodeURIComponent(path)}&sha=${sha}`),
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/** The diff of one file a commit changed, or that the commits after `base` up to `sha` changed. */
export function useCommitDiff(path: string, sha: string, file: string, base?: string) {
  const query = `path=${encodeURIComponent(path)}&sha=${sha}&file=${encodeURIComponent(file)}${base ? `&base=${base}` : ""}`;
  return useQuery({
    queryKey: ["commit-diff", path, sha, file, base ?? ""],
    queryFn: () => json<{ patch: string }>(`/api/git/commit-diff?${query}`),
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/**
 * What a pull request from a worktree's branch would be; empty `target` and `base` ask for the
 * server's defaults (the clone's repo and its default branch).
 */
export function pullPlanQuery(path: string, target: string, base: string) {
  const query = new URLSearchParams({ path, target, base });
  return {
    queryKey: ["pull-plan", path, target, base],
    queryFn: () => json<PullPlan>(`/api/pull/plan?${query}`),
  };
}

/** Load the PR plan as the destination or base selection changes. */
export function usePullPlan(path: string, target: string, base: string) {
  return useQuery({
    ...pullPlanQuery(path, target, base),
    placeholderData: (previous) => previous,
  });
}

/** The branches of a repo on GitHub that a pull request can go into; null asks for nothing. */
export function usePullBases(slug: string | null) {
  return useQuery({
    queryKey: ["pull-bases", slug?.toLowerCase()],
    queryFn: () => json<{ branches: string[] }>(`/api/pull/bases?slug=${encodeURIComponent(slug ?? "")}`),
    enabled: slug !== null,
  });
}

/** All original commits available to backport from a merged pull request. */
export function useBackportCommits(slug: string, number: number, enabled: boolean) {
  const params = new URLSearchParams({ slug, number: String(number) });
  return useQuery({
    queryKey: ["backport-commits", slug.toLowerCase(), number],
    queryFn: () => json<{ headSha: string; commits: FollowUpCommit[] }>(`/api/pull/follow-up/commits?${params}`),
    enabled,
    retry: false,
  });
}

/** What stacking a pull request on the one whose branch it goes into would do (ADR 0036), read while `enabled`. */
export function useStackPlan(slug: string, number: number, enabled: boolean) {
  return useQuery({
    queryKey: ["stack-plan", slug.toLowerCase(), number],
    queryFn: () => json<StackPlan>(`/api/pull/stack-plan?slug=${encodeURIComponent(slug)}&number=${number}`),
    enabled,
  });
}

/** Forgotten work across every clone; read again every few minutes, as it changes slowly. */
export function useForgotten(enabled: boolean) {
  return useQuery({
    queryKey: ["forgotten"],
    queryFn: () => json<ForgottenRepo[]>("/api/forgotten"),
    enabled,
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
  });
}

/** Read one stash by its clone and full object ID, with live worktree status. */
export function useStashPreview(clone: string, oid: string) {
  const query = new URLSearchParams({ clone, oid });
  return useQuery({
    queryKey: ["stash", clone, oid],
    queryFn: ({ signal }) => json<StashPreview>(`/api/git/stash?${query}`, { signal }),
    refetchOnMount: "always",
  });
}

/** Read a patch for the selected stash file, including files stored in its untracked tree. */
export function useStashDiff(clone: string, oid: string, file: string | null, untracked: boolean) {
  const query = new URLSearchParams({ clone, oid, file: file ?? "", untracked: untracked ? "1" : "0" });
  return useQuery({
    queryKey: ["stash-diff", clone, oid, file, untracked],
    queryFn: ({ signal }) => json<StashDiff>(`/api/git/stash-diff?${query}`, { signal }),
    enabled: file !== null,
  });
}

/** What the collisions of the board depend on: the commits of its open pull requests and worktrees. */
export function collisionVersion({ local, remote }: Pick<Snapshot, "local" | "remote">): string {
  return JSON.stringify([
    local.map((repo) => [repo.path, ...repo.worktrees.map(({ branch, head }) => `${branch} ${head}`)]),
    Object.values(remote).map((repo) => [repo.defaultBranchSha, ...repo.pulls.map(({ headSha }) => headSha)]),
  ]);
}

/**
 * Open pull requests and worktree branches that conflict with each other (ADR 0032), read again
 * when one of them gets a commit, and every few minutes for what was fetched since.
 */
export function useCollisions(): Collision[] {
  const { data: version } = useQuery({
    queryKey: ["snapshot"],
    queryFn: readSnapshot,
    staleTime: Number.POSITIVE_INFINITY,
    select: collisionVersion,
  });
  const { data } = useQuery({
    queryKey: ["collisions", version],
    queryFn: () => json<Collision[]>("/api/collisions"),
    enabled: version !== undefined,
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
    placeholderData: (previous) => previous,
  });
  return data ?? NO_COLLISIONS;
}
const NO_COLLISIONS: Collision[] = [];

/**
 * Finished branches and their worktrees, for the prune dialog: of the clones that own the given
 * worktrees, or of every clone not hidden when it is null. Read each time the dialog opens.
 */
export function usePruneList(paths: string[] | null) {
  const query = paths ? `?${new URLSearchParams(paths.map((path) => ["path", path]))}` : "";
  return useQuery({
    queryKey: ["prune", paths],
    queryFn: () => json<PruneList>(`/api/git/prune${query}`),
    enabled: paths === null || paths.length > 0,
    staleTime: 0,
    gcTime: 0,
  });
}

/** GitHub branches eligible for explicit cleanup in one repository. */
export function useRemotePruneCandidates(slug: string, enabled: boolean) {
  return useQuery({
    queryKey: ["remote-prune", slug],
    queryFn: ({ signal }) =>
      json<RemotePruneCandidate[]>(`/api/repo/prune-branches?slug=${encodeURIComponent(slug)}`, { signal }),
    enabled,
  });
}

/**
 * The finished branches of the clones that own the given worktrees, as the prune dialog lists
 * them, to mark the worktrees whose work has landed. Kept a minute, as it asks GitHub.
 */
export function useFinished(paths: string[], enabled: boolean) {
  const query = new URLSearchParams(paths.map((path) => ["path", path]));
  return useQuery({
    queryKey: ["finished", paths],
    queryFn: () => json<PruneList>(`/api/git/prune?${query}`),
    enabled: enabled && paths.length > 0,
    staleTime: 60_000,
  });
}

/** The user's activity between two dates (YYYY-MM-DD), read when the activity tab shows it. */
export function useActivity(from: string, to: string) {
  return useQuery({
    queryKey: ["activity", from, to],
    queryFn: () => json<Activity>(`/api/activity?from=${from}&to=${to}`),
    // a partial answer (GitHub could not be read, e.g. its search limit was hit) is asked for again next time
    staleTime: (query) => (query.state.data?.problems.length ? 0 : 60_000),
  });
}

/** The commits of a clone's default branch for the Insights tab, by row key. */
export function useCommitHistory(key: string, enabled: boolean) {
  return useQuery({
    queryKey: ["insights", key, "commits"],
    queryFn: () => json<CommitHistory>(`/api/repo/insights/commits?${new URLSearchParams({ key })}`),
    enabled,
    staleTime: 60_000,
  });
}

/** What GitHub knows of a repo's work from `since` (ms, -Infinity for all) on, for the Insights tab. */
export function useGitHubHistory(key: string, since: number, enabled: boolean) {
  const query = new URLSearchParams({ key });
  if (Number.isFinite(since)) query.set("since", new Date(since).toISOString());
  return useQuery({
    queryKey: ["insights", key, "github", since],
    queryFn: () => json<GitHubHistory>(`/api/repo/insights/github?${query}`),
    enabled,
    staleTime: 60_000,
  });
}

/** Keep the wider reports on their 30-second local cadence even when Git status is read faster. */
function boardReportVersion(snapshot: Snapshot): string {
  const local = snapshot.localAt ? Math.floor(Date.parse(snapshot.localAt) / 30_000) : 0;
  return `${local}|${snapshot.remoteAt}`;
}

/** How long a board report may take: a clone git is stuck on holds up the whole report. */
export const REPORT_TIMEOUT_MS = 120_000;
const TIMED_OUT = 504;

/** Read a board report, or fail saying so when the server does not answer in time. */
export async function readReport<T>(url: string): Promise<T> {
  const signal = AbortSignal.timeout(REPORT_TIMEOUT_MS);
  try {
    const report = await json<T>(url, { signal });
    // json answers null for a body cut off halfway
    signal.throwIfAborted();
    return report;
  } catch (error) {
    if (!signal.aborted) throw error;
    throw new RequestError(
      `redpaw did not answer within ${REPORT_TIMEOUT_MS / 60_000} minutes. Git may be stuck on one of the clones, such as one on a slow or disconnected drive.`,
      TIMED_OUT,
    );
  }
}

/** The board version a report is read for, and why the read before it failed. */
export interface ReportRead {
  version: string | undefined;
  lastError: Error | null;
}

/**
 * The read a report should be on. It stays on the one under way while the board moves on: each
 * version is a query of its own, so moving on would drop the answer, and a report slower than the
 * board's refreshes would never show.
 */
export function nextReportRead(
  read: ReportRead,
  version: string | undefined,
  report: { isFetching: boolean; error: Error | null },
): ReportRead {
  return version === read.version || report.isFetching ? read : { version, lastError: report.error };
}

/**
 * A report over every clone, read again whenever the board's local or GitHub state changes: a fetch
 * brings new tags, and CI decides the state.
 */
function useBoardReport<T, D = T>(name: string, url: string, select?: (data: T) => D, verifiedVersion?: string) {
  const { data: version } = useQuery({
    queryKey: ["snapshot"],
    queryFn: readSnapshot,
    staleTime: Number.POSITIVE_INFINITY,
    select: boardReportVersion,
  });
  const [read, setRead] = useState<ReportRead>({ version, lastError: null });
  const report = useQuery<T, Error, D>({
    queryKey: [name, read.version],
    queryFn: () => readReport<T>(url),
    enabled: read.version !== undefined,
    placeholderData: keepPreviousData,
    refetchOnMount: verifiedVersion !== undefined && read.version === verifiedVersion ? false : undefined,
    // redpaw usually runs on this machine: a browser that is offline can still reach it
    networkMode: "always",
    retry: (count, error) => count < 1 && !(error instanceof RequestError && error.status === TIMED_OUT),
    select,
  });
  const next = nextReportRead(read, version, report);
  if (next !== read) setRead(next);
  // a slow read fails after the board has moved on, so its error shows during the next one
  const waiting = report.isPending || report.isPlaceholderData;
  return { report, lastError: waiting ? read.lastError : null };
}

/** The release train, read when its tab shows, and why the read before the current one failed. */
export function useReleases(verifiedVersion?: string) {
  return useBoardReport<ReleaseRepo[]>("releases", "/api/releases", undefined, verifiedVersion);
}

/** Check which release drafts can still be edited and warm the report used by the repo page. */
export async function readReleases(
  client: QueryClient,
  snapshot: Snapshot,
): Promise<{ releases: ReleaseRepo[]; version: string }> {
  const version = boardReportVersion(snapshot);
  const releases = await client.fetchQuery({
    queryKey: ["releases", version],
    queryFn: () => readReport<ReleaseRepo[]>("/api/releases"),
    networkMode: "always",
    retry: false,
  });
  return { releases, version };
}

/** The drift report follows the same board refreshes as the Release train. */
export function useVersionDrift(): { data: DriftBoard | undefined; error: Error | null } {
  const { report, lastError } = useBoardReport<DriftBoard>("version-drift", "/api/releases/drift");
  return { data: report.data, error: report.error ?? lastError };
}

/** Start or end the saved downstream bump checklist. */
export function useBumpAction() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (
      action:
        | { start: DriftTarget & { repos: string[] } }
        | { end: string }
        | { select: { id: string; key: string; worktree: string } },
    ) => {
      if ("start" in action) return post("/api/releases/drift/start", action.start);
      if ("select" in action) return post("/api/releases/drift/worktree", action.select);
      return post("/api/releases/drift/end", { id: action.end });
    },
    onSettled: () => client.invalidateQueries({ queryKey: ["version-drift"] }),
  });
}

/**
 * The repo health checks (ADR 0023), by row key, and why they could not be read; read again when
 * the board changes, and after the health settings are saved.
 */
export function useHealth() {
  // the settings are not part of the key: they change on the page before the server has them, so
  // useSaveConfig refetches once the server answers
  const { report, lastError } = useBoardReport("health", "/api/repo-health", healthByKey);
  return { health: report.data, error: report.error ?? lastError, updating: report.isPlaceholderData };
}

/** Load one GitHub repo's effective ruleset rules when its Health tab is shown. */
export function useHealthBranchRules(slug: string, branch: string | null) {
  return useQuery({
    queryKey: ["health-branch-rules", slug, branch],
    queryFn: () => json<HealthBranchRules>(`/api/repo/health-rules?slug=${encodeURIComponent(slug)}`),
    staleTime: 60_000,
    retry: false,
  });
}

/** Settings the health checks read; hiding a repo changes the board baselines too. */
const HEALTH_SETTINGS: (keyof Config)[] = [
  "healthChecks",
  "healthStaleMonths",
  "healthPythonFloor",
  "healthNodeFloor",
  "hidden",
];

/** Health by row key; outside the hook so the map is only built again when the answer changes. */
function healthByKey(repos: RepoHealth[]): Map<string, RepoHealth> {
  return new Map(repos.map((repo) => [repo.key, repo]));
}

/** The release run (ADR 0021), which comes with the board; null when there is none. */
export function useReleaseRun(): ReleaseRun | null {
  const { data } = useQuery({
    queryKey: ["snapshot"],
    queryFn: readSnapshot,
    staleTime: Number.POSITIVE_INFINITY,
    select: (snapshot) => snapshot.releaseRun ?? null,
  });
  return data ?? null;
}

/** Lower-cased `slug#number`, the key of a pull request set to merge when green. */
export const greenMergeKey = (slug: string, number: number): string => `${slug.toLowerCase()}#${number}`;

/** Pull requests set to merge when green (ADR 0025), and those that ended lately, by greenMergeKey. */
export function useGreenMerges(): Map<string, GreenMerge> {
  const { data } = useQuery({
    queryKey: ["snapshot"],
    queryFn: readSnapshot,
    staleTime: Number.POSITIVE_INFINITY,
    select: (snapshot) => snapshot.greenMerges,
  });
  return new Map((data ?? []).map((merge) => [greenMergeKey(merge.slug, merge.number), merge]));
}

/** The GitHub login of the viewer, once the board has read it. */
export function useViewer(): string | null {
  const { data } = useQuery({
    queryKey: ["snapshot"],
    queryFn: readSnapshot,
    staleTime: Number.POSITIVE_INFINITY,
    select: (snapshot) => snapshot.viewer,
  });
  return data ?? null;
}

/**
 * How many commits pull requests are behind their base (issue #106), by greenMergeKey; read for
 * open pull requests with update controls, again every 3 minutes, after a write and when the head
 * moves or the pull request is retargeted.
 */
export function usePullsBehind(
  pulls: { slug: string; number: number; headSha: string; baseRef: string }[],
): Record<string, number | null> {
  const refs = new Map(pulls.map(({ slug, number, headSha, baseRef }) => [`${slug}#${number}`, [headSha, baseRef]]));
  const keys = [...refs.keys()].sort().slice(0, 50);
  const { data } = useQuery({
    queryKey: ["behind", keys.map((key) => [key, refs.get(key)])],
    queryFn: () =>
      json<Record<string, number | null>>(
        `/api/pulls/behind?${keys.map((key) => `pull=${encodeURIComponent(key)}`).join("&")}`,
      ),
    enabled: keys.length > 0,
    staleTime: 60_000,
    refetchInterval: 180_000,
  });
  return data ?? {};
}

/** How pull requests stand now, for the confirmation of a batch merge (ADR 0033); one GitHub could not read is left out. */
export async function readMergePreviews(pulls: { slug: string; number: number }[]): Promise<MergePreview[]> {
  const previews: MergePreview[] = [];
  for (let start = 0; start < pulls.length; start += MERGE_BATCH_LIMIT) {
    const query = new URLSearchParams();
    for (const { slug, number } of pulls.slice(start, start + MERGE_BATCH_LIMIT))
      query.append("pull", `${slug}#${number}`);
    previews.push(...(await json<MergePreview[]>(`/api/pulls/merge-preview?${query}`)));
  }
  return previews;
}

/** What the server answers (202) when a GitHub write hit a rate limit and waits in the retry queue (ADR 0028). */
export interface Queued {
  queued: RetryItem;
  message: string;
}

/** Whether a write's answer says it was queued to retry. */
export function isQueued(answer: unknown): answer is Queued {
  return typeof answer === "object" && answer !== null && "queued" in answer;
}

/** "Merge #42 (squash)": what a queued write is, at the start of a line. */
export function retryTitle(item: Pick<RetryItem, "action" | "number" | "method">): string {
  const what = describeRetry(item);
  return `${what.charAt(0).toUpperCase()}${what.slice(1)}`;
}

/**
 * The toast of a write queued to retry: a warning that links to the action history. The time is
 * this browser's, which may differ from the server's for a paired device.
 */
export function queuedOutcome({ queued }: Queued): Outcome {
  return {
    kind: "warning",
    message: `${retryTitle(queued)}: ${queued.note}; queued to retry at ${timeOfDay(queued.nextAt)}`,
  };
}

/** Whether a retry is still queued, not ended. */
export const retryQueued = (item: RetryItem): boolean => item.state === "waiting" || item.state === "running";

/** Rate-limited GitHub writes waiting to be sent again (ADR 0028), and those that ended in the last hour. */
export function useRetries(): RetryItem[] {
  const { data } = useQuery({
    queryKey: ["snapshot"],
    queryFn: readSnapshot,
    staleTime: Number.POSITIVE_INFINITY,
    select: (snapshot) => snapshot.retries,
  });
  return data ?? [];
}

/** Send a queued write now, or cancel it; the queue itself comes with the board. */
export function useRetryAction() {
  return useMutation({
    mutationFn: ({ id, cancel = false }: { id: string; cancel?: boolean }) =>
      post(`/api/retries/${cancel ? "cancel" : "run"}`, { id }),
    onError: (error) => showToast("error", errorMessage(error)),
  });
}

/** What the server answers when a pull request is set to merge when green. */
interface GreenMergeSet {
  via: "github" | "redpaw";
  method: MergeMethod;
}

/**
 * Set a pull request to merge once its checks pass, at the head shown (GitHub's auto-merge where it
 * can wait, else redpaw), or `stop` one redpaw keeps. The list itself comes with the board.
 */
export function useGreenMergeAction() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({
      slug,
      number,
      headSha,
      method,
      rerunFailed = false,
      stop = false,
    }: {
      slug: string;
      number: number;
      headSha: string;
      method?: MergeMethod;
      rerunFailed?: boolean;
      stop?: boolean;
    }) =>
      stop
        ? tracked(
            () => post("/api/pull/stop-merge-when-green", { slug, number }),
            `Stopping #${number} from merging when green`,
            `#${number} no longer merges when its checks pass`,
            { history: true },
          )
        : tracked(
            () =>
              post<GreenMergeSet | Queued>("/api/pull/merge-when-green", {
                slug,
                number,
                headSha,
                method,
                rerunFailed,
              }),
            `Setting #${number} to merge when green`,
            (set) =>
              isQueued(set)
                ? queuedOutcome(set)
                : set.via === "github"
                  ? `GitHub merges #${number} once its checks pass`
                  : `redpaw merges #${number} once its checks pass, while a page is open`,
            { history: true },
          ),
    onSuccess: (_data, { slug, number }) =>
      client.invalidateQueries({ queryKey: ["pull", slug.toLowerCase(), number] }),
  });
}

/**
 * Ask the release run to do something: `path` is the action under /api/releases/run ("" starts a
 * run). The answer is the run as it now is, which shows at once, before its patch comes.
 */
export function useRunAction() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ path, body }: { path: string; body?: unknown }) =>
      post<ReleaseRun | null>(`/api/releases/run${path}`, body ?? {}),
    onSuccess: (run) => {
      client.setQueryData<Snapshot>(["snapshot"], (old) => (old ? { ...old, releaseRun: run } : old));
    },
    onError: (error) => showToast("error", errorMessage(error)),
  });
}

/**
 * Fetch the clones on the release train, or the one with `key`; the train reads itself again after.
 * With `toast`, its progress and outcome show in a toast, for a fetch the user asked for. Rejects
 * naming the clones that could not be fetched.
 */
export function useFetchReleases(toast = false) {
  const client = useQueryClient();
  return useMutation({
    onSettled: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ["releases"] }),
        client.invalidateQueries({ queryKey: ["version-drift"] }),
      ]);
    },
    mutationFn: async (key?: string) => {
      const results: BulkResult[] = [];
      let total: number | null = null;
      const id = toast ? showProgress("Fetching the release train", 0, null) : null;
      try {
        await postLines<BulkEvent>("/api/releases/fetch", key ? { key } : {}, (event) => {
          if ("total" in event) total = event.total;
          else results.push(event.result);
          if (id !== null) showProgress("Fetching the release train", results.length, total, id);
        });
      } catch (error) {
        if (id !== null) showToast("error", errorMessage(error), id);
        throw error;
      }
      if (id !== null) finishSteps(id, results, "Fetched the release train", total);
      const failed = results.filter((result) => !result.ok).map((result) => result.name);
      if (failed.length > 0) throw new Error(`Could not fetch ${failed.join(", ")}`);
      if (total !== null && results.length < total) throw new Error("The fetch ended before every clone answered");
    },
  });
}

/**
 * Open Renovate and Dependabot pull requests of the repos `slugs`, grouped by update (ADR 0022),
 * read when the Dependency updates tab shows and again a minute later.
 */
export function useDepUpdates(slugs: string[], enabled: boolean) {
  return useQuery({
    queryKey: ["deps", slugs],
    queryFn: () => {
      const query = new URLSearchParams();
      for (const slug of slugs) query.append("repo", slug);
      return json<DepUpdates>(`/api/deps?${query}`);
    },
    enabled: enabled && slugs.length > 0,
    staleTime: 60_000,
    // only while the tab shows; a hidden page is not polled
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  });
}

/** Labels and assignable people of a repo, fetched when the new-issue dialog selects it. */
/**
 * The issue browser: pages of issues matching `filters` from GitHub search, the next one read on
 * `fetchNextPage`. Asked for only when `enabled` and there is a repo to search.
 */
export function useIssueSearch(filters: IssueFilters, enabled: boolean) {
  return useBoardSearch<FoundIssue>("issues", filters, enabled);
}

/** The pull request browser, as `useIssueSearch`. */
export function usePullSearch(filters: PullFilters, enabled: boolean, queue = false) {
  return useBoardSearch<FoundPull>("pulls", filters, enabled, queue);
}

function useBoardSearch<Item>(
  kind: "issues" | "pulls",
  filters: SearchFilters<string>,
  enabled: boolean,
  queue = false,
) {
  return useInfiniteQuery({
    queryKey: queue ? [`${kind}-search`, filters, "queue"] : [`${kind}-search`, filters],
    queryFn: ({ pageParam }) => {
      const query = new URLSearchParams({
        state: filters.state,
        q: filters.text,
        label: filters.label,
        assignee: filters.assignee,
        author: filters.author,
        sort: filters.sort ?? "updated",
        nolabel: filters.noLabel ? "1" : "",
        noassignee: filters.noAssignee ? "1" : "",
        page: String(pageParam),
      });
      if (queue) query.set("queue", "1");
      for (const slug of filters.repos) query.append("repo", slug);
      return json<SearchPage<Item>>(`/api/${kind}/search?${query}`);
    },
    initialPageParam: 1,
    getNextPageParam: (last, pages) => (last.hasMore ? pages.length + 1 : undefined),
    enabled: enabled && filters.repos.length > 0,
    // GitHub allows 30 searches a minute, and reading a stale search again reads every page loaded;
    // a search is read again only after one of our own writes (searchCache.ts) or once the cache
    // has let go of it (5 minutes after the tab closed)
    staleTime: Number.POSITIVE_INFINITY,
    placeholderData: queue ? undefined : keepPreviousData,
  });
}

/** Recently updated issues and pull requests, queried and cached separately for each repo. */
export function useMentions(slugs: readonly string[], enabled: boolean) {
  return useQueries({
    queries: slugs.map((slug) => ({
      queryKey: ["mentions", slug],
      queryFn: () => json<Mention[]>(`/api/mentions?slug=${encodeURIComponent(slug)}`),
      enabled,
      staleTime: 60_000,
    })),
  });
}

function issueOptionsQuery(slug: string | null) {
  return {
    queryKey: ["issue-options", slug],
    queryFn: () => json<IssueOptions>(`/api/issue-options?slug=${encodeURIComponent(slug ?? "")}`),
    enabled: slug !== null,
    staleTime: 300_000,
  };
}

export function useIssueOptions(slug: string | null) {
  return useQuery(issueOptionsQuery(slug));
}

/**
 * The labels and assignable people every one of `slugs` has, for a write to issues of several
 * repos at once; undefined until each repo's list is read. Labels are matched by name, people by login.
 */
export function useSharedIssueOptions(slugs: string[]): {
  options: IssueOptions | undefined;
  error: unknown;
} {
  return useQueries({
    queries: slugs.map((slug) => issueOptionsQuery(slug)),
    combine: (results) => {
      const error = results.find((result) => result.error)?.error ?? null;
      if (results.length === 0 || results.some((result) => !result.data)) return { options: undefined, error };
      const [first, ...rest] = results.map((result) => result.data as IssueOptions);
      const lower = (names: string[]) => new Set(names.map((name) => name.toLowerCase()));
      const labelSets = rest.map((options) => lower(options.labels.map((label) => label.name)));
      const peopleSets = rest.map((options) => lower(options.assignees));
      return {
        error,
        options: {
          labels: (first?.labels ?? []).filter((label) => labelSets.every((set) => set.has(label.name.toLowerCase()))),
          assignees: (first?.assignees ?? []).filter((login) =>
            peopleSets.every((set) => set.has(login.toLowerCase())),
          ),
        },
      };
    },
  });
}

/** The cache key and reader for one pull request in full. */
export function pullQuery(slug: string, number: number) {
  return {
    queryKey: ["pull", slug.toLowerCase(), number],
    queryFn: () => json<PullDetail>(`/api/pull?slug=${encodeURIComponent(slug)}&number=${number}`),
  };
}

/** One pull request in full. */
export function usePull(slug: string, number: number) {
  return useQuery({
    ...pullQuery(slug, number),
    staleTime: 30_000,
    refetchInterval: (query: { state: { data?: PullDetail } }) => pullRefetchMs(query.state.data),
    // the merge decision is made from this, so coming back to the tab shows what changed meanwhile
    refetchOnWindowFocus: true,
  });
}

/**
 * The files one commit of a pull request changed (`base` null), or that changed from commit `base`
 * to commit `head`; null `head` asks for nothing. Kept for good, as commits never change.
 */
export function usePullChanges(slug: string, number: number, head: string | null, base: string | null) {
  const params = new URLSearchParams({ slug, number: String(number), head: head ?? "", ...(base ? { base } : {}) });
  return useQuery({
    queryKey: ["pull-changes", slug.toLowerCase(), number, head, base],
    queryFn: () => json<PullChanges>(`/api/pull/changes?${params}`),
    enabled: head !== null,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
}

/** How long after a pull request last changed its running checks are read every 15 seconds. */
const BUSY_CHECKS_MS = 30 * 60_000;

/**
 * How often an open pull request page reads it again, or false to stop. GitHub works out whether a
 * pull request conflicts only once asked, and again whenever its base moves, so it is read soon
 * while that is UNKNOWN, every 15 seconds while checks run and every minute otherwise. A check
 * still running half an hour after the last change (a stuck queue) gets the minute; a required
 * check nothing reports (EXPECTED) never counts as running.
 */
export function pullRefetchMs(pull: PullDetail | undefined, now = Date.now()): number | false {
  if (pull?.state !== "OPEN") return false;
  if (pull.mergeable === "UNKNOWN") return 4_000;
  const running = pull.checks === "PENDING" || pull.checkRuns.some((check) => check.status !== "completed");
  const recent = now - Date.parse(pull.updatedAt) < BUSY_CHECKS_MS;
  return running && recent ? 15_000 : 60_000;
}

/**
 * The files an open pull request conflicts on, worked out in its clone on this machine after a
 * fetch. Only asked while GitHub says it conflicts and the repo has a clone here.
 */
export function usePullConflicts(pull: PullDetail, hasClone: boolean): UseQueryResult<PullConflicts> {
  const { slug, number, baseRef, headRef, headSha } = pull;
  const params = new URLSearchParams({ slug, number: String(number), base: baseRef, branch: headRef, head: headSha });
  return useQuery({
    queryKey: ["pull-conflicts", slug.toLowerCase(), number, baseRef, headSha],
    queryFn: () => json<PullConflicts>(`/api/pull/conflicts?${params}`),
    enabled: hasClone && pull.state === "OPEN" && pull.mergeable === "CONFLICTING",
    // each read fetches from origin
    staleTime: 60_000,
    retry: false,
  });
}

/** The cache key and reader for an issue, which may turn out to be a pull request. */
export function issueQuery(slug: string, number: number) {
  return {
    queryKey: issueKey(slug, number),
    queryFn: () => json<IssueLookup>(`/api/issue?slug=${encodeURIComponent(slug)}&number=${number}`),
  };
}

/** One issue in full, or word that the number is a pull request. Read again after writes and on return to the tab. */
export function useIssue(slug: string, number: number) {
  return useQuery({
    ...issueQuery(slug, number),
    staleTime: 30_000,
    // the page does not poll, so coming back to it shows what changed meanwhile
    refetchOnWindowFocus: true,
  });
}

/** The query key of one issue, to read it again after a change. */
export function issueKey(slug: string, number: number): (string | number)[] {
  return ["issue", slug.toLowerCase(), number];
}

/** One workflow run with its jobs, polled while it is in flight. */
export function useRun(slug: string, runId: number, rerun?: { attempt: number; until: number } | null) {
  return useQuery({
    queryKey: ["run", slug.toLowerCase(), runId],
    queryFn: () => json<RunDetail>(`/api/run?slug=${encodeURIComponent(slug)}&runId=${runId}`),
    staleTime: 10_000,
    refetchInterval: (query) => {
      const run = query.state.data;
      if (rerun && run && run.attempt <= rerun.attempt && Date.now() < rerun.until) return 2_000;
      return run?.run.status === "completed" ? false : 10_000;
    },
  });
}

/** Check links for one failing commit in the CI failures view. */
export function readCommitFailures(slug: string, sha: string): Promise<CommitFailures> {
  return json(`/api/commit-ci-failures?${new URLSearchParams({ slug, sha })}`);
}

/** Key of a repo's recent runs in the query cache. */
export function repoRunsKey(slug: string): string[] {
  return ["repo-runs", slug.toLowerCase()];
}

function repoRuns(slug: string): Promise<RepoRun[]> {
  return json<RepoRun[]>(`/api/runs?slug=${encodeURIComponent(slug)}`);
}

/** Recent runs of every workflow of a repo, from the cache when they were read moments ago. */
export function fetchRepoRuns(client: QueryClient, slug: string): Promise<RepoRun[]> {
  return client.fetchQuery({ queryKey: repoRunsKey(slug), queryFn: () => repoRuns(slug), staleTime: 10_000 });
}

/** Recent runs of every workflow of a repo, read again more often while one is in flight. */
export function useRepoRuns(slug: string | null) {
  return useQuery({
    queryKey: repoRunsKey(slug ?? ""),
    queryFn: () => repoRuns(slug ?? ""),
    enabled: slug !== null,
    staleTime: 10_000,
    refetchInterval: (query) => (query.state.data?.some((run) => run.status !== "completed") ? 10_000 : 60_000),
  });
}

/** How often the log of a job in progress is read again. */
const LIVE_LOG_MS = 5_000;

/**
 * Log tail, annotations and parsed test results of a job, fetched once the job is opened. With
 * `live` (the job is still running) the log so far is read again every few seconds, under a key
 * of its own so the finished job's full report replaces it.
 */
export function useJob(slug: string, jobId: number, enabled: boolean, live = false) {
  return useQuery({
    queryKey: ["job", slug.toLowerCase(), jobId, ...(live ? ["live"] : [])],
    queryFn: () => json<JobReport>(`/api/job?slug=${encodeURIComponent(slug)}&jobId=${jobId}`),
    enabled,
    // a finished job does not change; a rerun makes a new one
    staleTime: live ? 0 : Number.POSITIVE_INFINITY,
    refetchInterval: live ? LIVE_LOG_MS : false,
  });
}

/** Test results from the report files of a finished run. */
export function useRunReports(run: RunDetail) {
  const query = `slug=${encodeURIComponent(run.slug)}&runId=${run.run.id}&attempt=${run.attempt}`;
  return useQuery({
    queryKey: ["run-reports", run.slug.toLowerCase(), run.run.id, run.attempt],
    queryFn: () => json<TestReport[]>(`/api/run/reports?${query}`),
    enabled: run.run.status === "completed",
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/** Failed tests of a finished rerun set against the attempt before it; off for a first attempt. */
export function useAttemptComparison(run: RunDetail) {
  const query = `slug=${encodeURIComponent(run.slug)}&runId=${run.run.id}&attempt=${run.attempt}`;
  return useQuery({
    queryKey: ["run-compare", run.slug.toLowerCase(), run.run.id, run.attempt],
    queryFn: () => json<AttemptComparison>(`/api/run/compare?${query}`),
    enabled: run.run.status === "completed" && run.attempt > 1,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/** Which AI providers the server's machine has, for the settings dialog. */
export function useAiStatus(enabled: boolean) {
  return useQuery({ queryKey: ["ai"], queryFn: () => json<AiStatus>("/api/ai"), enabled, staleTime: 30_000 });
}

/**
 * Folders of clones found on the server's machine, for the first run. Read once: each read scans
 * the home folder.
 */
export function useSetupFolders(enabled: boolean): UseQueryResult<FolderSuggestion[]> {
  return useQuery({
    queryKey: ["setup", "folders"],
    queryFn: () => json<FolderSuggestion[]>("/api/setup/folders"),
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/**
 * Whether git, gh and the AI CLIs are installed on the server's machine, for the first run. Read
 * once, as each read starts several processes; `refetch` checks again.
 */
export function useSetupTools(enabled: boolean): UseQueryResult<SetupTools> {
  return useQuery({
    queryKey: ["setup", "tools"],
    queryFn: () => json<SetupTools>("/api/setup/tools"),
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/**
 * Each folder to scan from the settings (`roots`), with how many repos it holds or why none. Read
 * on every mount, since folders change on disk, and again once a change to the list is saved.
 */
export function useSetupRoots(enabled: boolean): UseQueryResult<RootStatus[]> {
  return useQuery({ queryKey: ["setup", "roots"], queryFn: () => json<RootStatus[]>("/api/setup/roots"), enabled });
}

/** The key under which a summary is kept in the query cache. */
export function summaryQueryKey(kind: SummaryKind, slug: string, ref: string): string[] {
  return ["summary", kind, slug.toLowerCase(), ref];
}

/** The AI summary already written for a commit ("pull"), a run attempt ("run") or a job step ("step"), if any. */
export function useSummary(kind: SummaryKind, slug: string, ref: string, enabled: boolean) {
  const query = `kind=${kind}&slug=${encodeURIComponent(slug)}&ref=${encodeURIComponent(ref)}`;
  return useQuery({
    queryKey: summaryQueryKey(kind, slug, ref),
    queryFn: () => json<{ summary: Summary | null }>(`/api/summary?${query}`),
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/** Whether this browser is on the server's machine, a paired device, or neither. */
export function useSession(): Session | undefined {
  return useQuery({
    queryKey: ["session"],
    queryFn: () => json<Session>("/api/session"),
    staleTime: Number.POSITIVE_INFINITY,
  }).data;
}

/** Remote access settings and paired devices, re-read while the dialog is open so a new device shows up. */
export function useRemote(enabled: boolean) {
  return useQuery({
    queryKey: ["remote"],
    queryFn: () => json<RemoteStatus>("/api/remote"),
    enabled,
    refetchInterval: enabled ? 5_000 : false,
  });
}

/** The GitHub rate limits and what the server sent against them, re-read while the settings are open. */
export function useGitHubUsage() {
  return useQuery({
    queryKey: ["github-usage"],
    queryFn: () => json<GitHubUsage>("/api/github-usage"),
    refetchInterval: 15_000,
  });
}

/** Size of the response cache on the server, for the settings. */
export function useCacheStats() {
  return useQuery({ queryKey: ["cache"], queryFn: () => json<CacheStats>("/api/cache") });
}

/**
 * Empty the response cache on the server; the settings then show its new size, and the summaries
 * and CI reports this page kept are read again rather than shown from before.
 */
export function useClearCache() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => post<CacheStats>("/api/cache/clear", {}),
    onSuccess: (stats) => {
      client.setQueryData(["cache"], stats);
      for (const key of ["summary", "commit-explain", "job", "run-reports"]) {
        void client.invalidateQueries({ queryKey: [key] });
      }
    },
  });
}

/** Counts the snapshots and patches the event stream brought, so a read over HTTP can tell it was overtaken. */
let streamRevision = 0;

/**
 * The snapshot over HTTP, until the event stream's comes. A read the stream overtook may be older
 * than what the page holds, and since a patch carries only the repos that changed, a repo it set
 * back would stay wrong until that repo changes again, so the page keeps what it holds instead.
 * A read built after a patch the stream has not delivered yet is fine: patches set whole values,
 * so applying it again changes nothing.
 */
export async function readSnapshot({ client }: Pick<QueryFunctionContext, "client">): Promise<Snapshot> {
  const started = streamRevision;
  const read = await json<Snapshot>("/api/snapshot");
  const held = client.getQueryData<Snapshot>(["snapshot"]);
  if (streamRevision !== started && held) return held;
  refreshChangedPulls(client, held, read);
  return read;
}

/** Put the snapshot the event stream sent in the cache. */
export function takeStreamSnapshot(client: QueryClient, snapshot: Snapshot): void {
  const previous = client.getQueryData<Snapshot>(["snapshot"]);
  streamRevision++;
  client.setQueryData(["snapshot"], snapshot);
  refreshChangedPulls(client, previous, snapshot);
  takeMergedPulls(client, previous, snapshot);
  takeEndedRetries(client, previous, snapshot);
}

/** Apply a patch the event stream sent to the snapshot in the cache. */
export function takeStreamPatch(client: QueryClient, patch: SnapshotPatch): void {
  const previous = client.getQueryData<Snapshot>(["snapshot"]);
  streamRevision++;
  client.setQueryData<Snapshot>(["snapshot"], (old) => (old ? applyPatch(old, patch) : old));
  const snapshot = client.getQueryData<Snapshot>(["snapshot"]);
  if (snapshot && (patch.remoteChanges || patch.remoteReads)) refreshChangedPulls(client, previous, snapshot);
  if (snapshot && patch.greenMerges) takeMergedPulls(client, previous, snapshot);
  if (snapshot && patch.retries) takeEndedRetries(client, previous, snapshot);
}

/** Handle focused refreshes even when the repo's overview data is unchanged. */
function takeRepoSearchRefreshes(client: QueryClient, previous: Snapshot | undefined, snapshot: Snapshot): Set<string> {
  const slugs = new Set<string>();
  if (previous) {
    for (const [slug, read] of Object.entries(snapshot.remoteReads ?? {})) {
      if (read.searchRefresh && read.searchRefresh !== previous.remoteReads?.[slug]?.searchRefresh) slugs.add(slug);
    }
  }
  // searches name a repo as GitHub does, which differs from its key once it was renamed
  const named = new Set([...slugs].map((key) => snapshot.remote[key]?.slug.toLowerCase() ?? key));
  if (named.size) refreshRepoSearches(client, named);
  return slugs;
}

/** Refresh cached searches when a GitHub read finds that a repo's open pull requests changed. */
function refreshChangedPulls(client: QueryClient, previous: Snapshot | undefined, snapshot: Snapshot): void {
  if (!previous) return;
  const focused = takeRepoSearchRefreshes(client, previous, snapshot);
  const focusedChanges = new Set<string>();
  let changed = false;
  for (const [slug, repo] of Object.entries(snapshot.remote)) {
    const old = previous.remote[slug];
    if (!old || old.error || repo.error || repo.stale) continue;
    const before = new Set(old.pulls.map((pull) => pull.number));
    const after = new Set(repo.pulls.map((pull) => pull.number));
    if (old.pullCount !== repo.pullCount || before.size !== after.size || [...before].some((id) => !after.has(id))) {
      if (focused.has(slug)) focusedChanges.add(repo.slug.toLowerCase());
      else changed = true;
      // Disappearing from this capped list does not prove a merge: it may have closed or moved out of the list.
      for (const number of before) {
        if (after.has(number)) continue;
        // a page can be open under the repo's name from before a rename
        for (const name of new Set([slug, repo.slug.toLowerCase()])) {
          void client.invalidateQueries({ queryKey: ["pull", name, number] });
        }
      }
    }
  }
  if (changed) searchesChanged(client);
  if (focusedChanges.size > 0) {
    // The overview can see a PR open or close before GitHub search indexes it.
    setTimeout(() => refreshRepoSearches(client, focusedChanges, ["pulls"]), SEARCH_INDEX_DELAY_MS);
  }
}

/** Apply newly completed background merges to the open pages and search results. */
function takeMergedPulls(client: QueryClient, previous: Snapshot | undefined, snapshot: Snapshot): void {
  for (const merge of snapshot.greenMerges ?? []) {
    if (merge.state !== "merged") continue;
    if (
      previous?.greenMerges?.some(
        (old) =>
          old.slug.toLowerCase() === merge.slug.toLowerCase() && old.number === merge.number && old.state === "merged",
      )
    )
      continue;
    mergedPull(client, merge.slug, merge.number);
    void client.invalidateQueries({ queryKey: ["pull", merge.slug.toLowerCase(), merge.number] });
  }
}

/**
 * Apply retries that ended since the last snapshot to the open pages and search results. How each
 * ended is an alert (alerts.ts), also for one that ended while no page was open.
 */
function takeEndedRetries(client: QueryClient, previous: Snapshot | undefined, snapshot: Snapshot): void {
  const before = new Map((previous?.retries ?? []).map((item) => [item.id, item.state]));
  for (const item of snapshot.retries ?? []) {
    const was = before.get(item.id);
    if ((was !== "waiting" && was !== "running") || retryQueued(item)) continue;
    if (item.state === "done" && item.action === "merge") mergedPull(client, item.slug, item.number);
    void client.invalidateQueries({ queryKey: ["pull", item.slug.toLowerCase(), item.number] });
  }
}

/** Wait before opening a new event stream after the server answered with an error. */
const RECONNECT_MS = 5_000;
/** How often at most an open action history or operations panel reads again while entries come in. */
const HISTORY_DELAY_MS = 500;

/**
 * `run` at most once every `ms`: the first call starts the wait, calls during it are folded into
 * the one at its end. Unlike waiting for calls to stop, a steady stream of calls still runs it.
 */
export function atMostEvery(ms: number, run: () => void): { call: () => void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    call: () => {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        run();
      }, ms);
    },
    cancel: () => {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}

/** The board snapshot, kept current by the server pushing patches. */
export function useSnapshot(): { snapshot: Snapshot | undefined; connected: boolean } {
  const client = useQueryClient();
  const [connected, setConnected] = useState(false);
  const { data } = useQuery({
    queryKey: ["snapshot"],
    queryFn: readSnapshot,
    staleTime: Number.POSITIVE_INFINITY,
  });

  useEffect(() => {
    let events: EventSource;
    let retry: ReturnType<typeof setTimeout> | undefined;
    /** The id of the open stream, by which the server hears that this page was hidden or shown. */
    let streamId: string | null = null;
    // while every page is hidden the server polls GitHub less often
    const reportVisibility = () => {
      if (streamId) post("/api/events/visibility", { id: streamId, visible: !document.hidden }).catch(() => undefined);
    };
    document.addEventListener("visibilitychange", reportVisibility);
    const connect = () => {
      streamId = null;
      events = new EventSource("/api/events");
      events.onopen = () => setConnected(true);
      events.onerror = () => {
        setConnected(false);
        void client.invalidateQueries({ queryKey: ["session"] }); // in case this device was revoked
        // the browser retries a dropped connection itself, but gives up for good after an error response
        if (events.readyState === EventSource.CLOSED) retry = setTimeout(connect, RECONNECT_MS);
      };
      events.addEventListener("snapshot", (event) => {
        takeStreamSnapshot(client, JSON.parse(event.data));
        // the snapshot carries the id of the stream; a stream starts out as shown
        streamId = event.lastEventId || null;
        if (document.hidden) reportVisibility();
      });
      events.addEventListener("patch", (event) => {
        takeStreamPatch(client, JSON.parse(event.data));
      });
      // the settings as saved from any page, so this one never works from an old copy
      events.addEventListener("config", (event) => {
        client.setQueryData(["config"], JSON.parse(event.data));
      });
      // an open action history or operations panel reads again, at most every HISTORY_DELAY_MS, so
      // the progress of a burst such as "Pull all" shows while it runs
      events.addEventListener("action", rereadHistory.call);
    };
    const rereadHistory = atMostEvery(HISTORY_DELAY_MS, () => void client.invalidateQueries({ queryKey: ["actions"] }));
    connect();
    return () => {
      document.removeEventListener("visibilitychange", reportVisibility);
      rereadHistory.cancel();
      clearTimeout(retry);
      events.close();
    };
  }, [client]);

  return { snapshot: data, connected };
}

export function useConfig(): Config | undefined {
  return useQuery({ queryKey: ["config"], queryFn: () => json<Config>("/api/config") }).data;
}

/** Recent GitHub release links shown on a Release train card. */
export function useReleaseLinks(key: string, enabled: boolean) {
  return useQuery({
    queryKey: ["release-links", key],
    queryFn: () => json<ReleaseLinkState[]>(`/api/releases/draft?${new URLSearchParams({ key })}`),
    enabled,
    refetchOnWindowFocus: true,
  });
}

/** Current GitHub release state for the tag selected on a card. */
export function useReleaseDraftStatus(key: string, tag: string | null) {
  return useQuery({
    queryKey: ["release-draft", key, tag],
    queryFn: () => json<ReleaseDraftStatus>(`/api/releases/draft?${new URLSearchParams({ key, tag: tag ?? "" })}`),
    enabled: Boolean(tag),
    refetchOnWindowFocus: true,
  });
}

/** Save notes to a GitHub draft and reread it even when the request fails. */
export function useSaveReleaseDraft(key: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { tag: string; sha: string; notes: string; previous: { id: number; notes: string } | null }) =>
      post("/api/releases/draft", { key, ...input }),
    onSettled: (_, _error, { tag }) =>
      Promise.all([
        client.invalidateQueries({ queryKey: ["release-draft", key, tag] }),
        client.invalidateQueries({ queryKey: ["release-links", key] }),
      ]),
  });
}

/** Save only this repository's expected asset filenames in the board settings. */
export function useSaveReleaseAssets(slug: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (names: string[]) =>
      json<Config>("/api/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ releaseAssets: { [slug.toLowerCase()]: names } }),
      }),
    onSuccess: (config) => client.setQueryData(["config"], config),
  });
}

/** The settings of `next` that differ from `known`; all of them when nothing is known. */
export function configChanges(known: Config | undefined, next: Config): Partial<Config> {
  const changed = (Object.keys(next) as (keyof Config)[]).filter(
    (key) => JSON.stringify(next[key]) !== JSON.stringify(known?.[key]),
  );
  return Object.fromEntries(changed.map((key) => [key, next[key]]));
}

/**
 * Save the config. Only the settings that changed are sent, so the server keeps what another page
 * changed in the rest. The server answers with the whole config, normalised.
 */
export function useSaveConfig(): (config: Config) => void {
  const client = useQueryClient();
  const { mutate } = useMutation({
    mutationFn: (changes: Partial<Config>) =>
      json<Config>("/api/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(changes),
      }),
    onSuccess: (config, changes) => {
      client.setQueryData(["config"], config);
      if (HEALTH_SETTINGS.some((key) => key in changes)) client.invalidateQueries({ queryKey: ["health"] });
      if ("hidden" in changes) client.invalidateQueries({ queryKey: ["version-drift"] });
      if ("roots" in changes) client.invalidateQueries({ queryKey: ["setup", "roots"] });
    },
    onError: () => client.invalidateQueries({ queryKey: ["config"] }),
  });
  return useCallback(
    (config: Config) => {
      mutate(configChanges(client.getQueryData<Config>(["config"]), config));
      client.setQueryData(["config"], config); // shown at once; the answer or an error corrects it
    },
    [client, mutate],
  );
}

/**
 * Mark inbox items seen at the change shown. The page shows it at once; the server tells every
 * page, and the snapshot is read again if it refuses.
 */
export function useMarkSeen(): (items: InboxItem[]) => void {
  const client = useQueryClient();
  return useCallback(
    (items: InboxItem[]) => {
      if (items.length === 0) return;
      const marks = items.map(({ url, updatedAt }) => ({ url, updatedAt }));
      client.setQueryData<Snapshot>(["snapshot"], (old) =>
        old
          ? { ...old, inboxSeen: { ...old.inboxSeen, ...Object.fromEntries(marks.map((m) => [m.url, m.updatedAt])) } }
          : old,
      );
      post("/api/inbox/seen", { items: marks }).catch(() => client.invalidateQueries({ queryKey: ["snapshot"] }));
    },
    [client],
  );
}

/** Mark a queue item done or snoozed, or bring it back with null. The page shows it at once. */
export function useMarkQueue(): (id: string, mark: QueueMark | null) => void {
  const client = useQueryClient();
  return useCallback(
    (id: string, mark: QueueMark | null) => {
      client.setQueryData<Snapshot>(["snapshot"], (old) => {
        if (!old) return old;
        const { [id]: _before, ...others } = old.queueMarks ?? {};
        return { ...old, queueMarks: mark ? { ...others, [id]: mark } : others };
      });
      post("/api/queue/mark", { id, version: null, ...mark }).catch((error: Error) => {
        showToast("error", `Could not save that: ${error.message}`);
        return client.invalidateQueries({ queryKey: ["snapshot"] });
      });
    },
    [client],
  );
}

export function useRefresh(): { refresh: () => void; refreshing: boolean } {
  const client = useQueryClient();
  const { mutate, isPending } = useMutation({
    mutationFn: () => post("/api/refresh", {}),
    // the board reads again on the server; the searches are read here
    onSuccess: () => invalidateSearches(client),
  });
  // stable, so a keyboard shortcut can hold on to it
  const refresh = useCallback(() => mutate(), [mutate]);
  return { refresh, refreshing: isPending };
}

/** Workflows and branches of a repo, fetched when the pin picker selects it. */
export function useWorkflows(slug: string | null) {
  return useQuery({
    queryKey: ["workflows", slug],
    queryFn: () =>
      json<{ workflows: Workflow[]; branches: string[] }>(`/api/workflows?slug=${encodeURIComponent(slug ?? "")}`),
    enabled: slug !== null,
    staleTime: 60_000,
  });
}

/** Load the input form for a specific branch or tag chosen in the workflow dialog. */
export function useWorkflowDispatchPlan(slug: string | null, workflowId: number | null, ref: string | null) {
  return useQuery({
    queryKey: ["workflow-dispatch", slug, workflowId, ref],
    queryFn: ({ signal }) => {
      const query = new URLSearchParams({ slug: slug ?? "", workflowId: String(workflowId), ref: ref ?? "" });
      return json<WorkflowDispatchPlan>(`/api/workflows/dispatch?${query}`, { signal });
    },
    enabled: Boolean(slug && workflowId && ref),
    retry: false,
  });
}

interface Clock {
  now: number;
  listeners: Set<() => void>;
  timer?: ReturnType<typeof setInterval>;
}

/** One clock per interval, shared by every component showing relative times, so they tick in one render. */
const clocks = new Map<number, Clock>();

function clockOf(everyMs: number): Clock {
  let clock = clocks.get(everyMs);
  if (!clock) {
    clock = { now: Date.now(), listeners: new Set() };
    clocks.set(everyMs, clock);
  }
  return clock;
}

/**
 * The time of the clock ticking every `everyMs`. A clock nobody listens to does not tick, so it
 * catches up here once it falls a tick behind; the value stays the same between ticks, as React
 * expects of a store.
 */
export function readClock(everyMs: number): number {
  const clock = clockOf(everyMs);
  if (!clock.timer && Date.now() - clock.now >= everyMs) clock.now = Date.now();
  return clock.now;
}

/**
 * Call `listener` on every tick of the clock ticking every `everyMs`. Its timer runs only while
 * someone listens. Returns the function that stops listening.
 */
export function subscribeClock(everyMs: number, listener: () => void): () => void {
  const clock = clockOf(everyMs);
  clock.listeners.add(listener);
  clock.timer ??= setInterval(() => {
    clock.now = Date.now();
    for (const notify of clock.listeners) notify();
  }, everyMs);
  return () => {
    clock.listeners.delete(listener);
    if (clock.listeners.size > 0) return;
    clearInterval(clock.timer);
    clock.timer = undefined;
  };
}

/**
 * Re-render on an interval so relative times stay current. Components using the same interval
 * share one timer, so a small label can keep its own time instead of its whole list re-rendering.
 */
export function useNow(everyMs = 15_000): number {
  const subscribe = useCallback((listener: () => void) => subscribeClock(everyMs, listener), [everyMs]);
  const read = () => readClock(everyMs);
  return useSyncExternalStore(subscribe, read, read);
}

/** "5s", "12m", "3h", "4d" since the given ISO time. */
export function ago(iso: string | null | undefined, now: number): string {
  if (!iso) return "never";
  const seconds = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  if (seconds < 86_400 * 60) return `${Math.floor(seconds / 86_400)}d`;
  return `${Math.floor(seconds / (86_400 * 30))}mo`;
}

/** What the action history dialog narrows its list to. */
export interface HistoryFilters {
  q: string;
  category: ActionCategory | "";
  /** A category to leave out, such as "ai", or "" for none. */
  except: ActionCategory | "";
  /** One type only, such as `ai.commit-message`, or "" for every type of the category. */
  type: ActionType | "";
  repo: string;
  failed: boolean;
  /** Milliseconds since the epoch, or null for all of the history. */
  since: number | null;
}

/**
 * The action history, newest first, a page at a time as `fetchNextPage` asks for more. Read only
 * while `enabled` (the dialog is open), so new actions do not read it again in the background.
 */
export function useActionHistory(
  filters: HistoryFilters,
  enabled: boolean,
): UseInfiniteQueryResult<InfiniteData<ActionPage, number | null>> {
  return useInfiniteQuery({
    queryKey: ["actions", filters],
    queryFn: ({ pageParam }) => {
      const query = new URLSearchParams();
      if (filters.q.trim()) query.set("q", filters.q.trim());
      if (filters.category) query.set("category", filters.category);
      if (filters.except) query.set("except", filters.except);
      if (filters.type) query.set("type", filters.type);
      if (filters.repo) query.set("repo", filters.repo);
      if (filters.failed) query.set("failed", "1");
      if (filters.since !== null) query.set("since", String(filters.since));
      if (pageParam !== null) query.set("before", String(pageParam));
      return json<ActionPage>(`/api/actions?${query}`);
    },
    initialPageParam: null as number | null,
    getNextPageParam: (last) => (last.more ? (last.entries.at(-1)?.id ?? undefined) : undefined),
    placeholderData: keepPreviousData,
    enabled,
  });
}

/**
 * The operations panel (issue #186): bulk runs of the last day with their number of steps, and the
 * entries of the last day. Under "actions", so a new entry reads it again while it is shown; read
 * only while `enabled` (the panel is open).
 */
export function useOperations(enabled: boolean): UseQueryResult<OperationsPage> {
  return useQuery({
    queryKey: ["actions", "operations"],
    queryFn: () => json<OperationsPage>("/api/operations"),
    placeholderData: keepPreviousData,
    enabled,
  });
}

/** One action history entry with its error and commands, which never change once recorded. */
export function useActionDetail(id: number | null): UseQueryResult<ActionDetail> {
  return useQuery({
    queryKey: ["action", id],
    queryFn: () => json<ActionDetail>(`/api/actions/detail?id=${id}`),
    enabled: id !== null,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

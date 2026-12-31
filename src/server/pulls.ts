/** One pull request in full, and the pull-request-level actions (ADR 0010). */

import { createHash } from "node:crypto";
import { completeReviewPatch, parsePatch } from "../shared/diff.ts";
import { blobType, MAX_BLOB_BYTES, MAX_TEXT_BYTES } from "../shared/files.ts";
import type {
  IssueLink,
  MergeMethod,
  PendingPullReview,
  PullChanges,
  PullCheck,
  PullComment,
  PullCommit,
  PullDetail,
  PullFile,
  PullForcePush,
  PullReviewEvent,
  PullReviewer,
  PullReviewLine,
  PullStack,
} from "../shared/types.ts";
import { MissingFile } from "./commits.ts";
import { checkState, GitHubError, graphql, type Json, restDownload, restGet, restSend } from "./github.ts";
import { Refusal } from "./history.ts";
import { changeStateWithComment } from "./issues.ts";

/** Files fetched per pull request: three pages of 100. */
const MAX_FILE_PAGES = 3;

/** Repo permissions that may set labels, assignees and requested reviewers. */
const TRIAGE: ReadonlySet<unknown> = new Set(["TRIAGE", "WRITE", "MAINTAIN", "ADMIN"]);
/** Permissions that may push to, and so delete, the repo's branches. */
const PUSH: ReadonlySet<unknown> = new Set(["WRITE", "MAINTAIN", "ADMIN"]);

/** The viewed states GitHub documents; anything else is read as UNVIEWED. */
const VIEWED: ReadonlySet<unknown> = new Set(["VIEWED", "UNVIEWED", "DISMISSED"]);

/** The review verdicts the reviewers list shows; a pending review is the viewer's unsent draft. */
const VERDICTS: ReadonlySet<unknown> = new Set(["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"]);

const LINK_FIELDS = "number title url state repository { nameWithOwner }";
const PENDING_COMMENTS_FIELDS = "totalCount nodes { id body } pageInfo { hasNextPage endCursor }";
const PENDING_REVIEW_FIELD = `
  pendingReviews: reviews(last: 100, states: [PENDING]) {
    nodes { id viewerDidAuthor commit { oid } body comments(first: 100) { ${PENDING_COMMENTS_FIELDS} } }
  }`;
const THREAD_PERMISSIONS = "viewerCanReply viewerCanResolve viewerCanUnresolve";
const THREAD_COMMENT_FIELDS = "id author { login } body createdAt url state";
const THREAD_FIELDS = `
  id isResolved isOutdated path line diffSide ${THREAD_PERMISSIONS}
  comments(first: 1) { totalCount nodes { ${THREAD_COMMENT_FIELDS} } }
  replies: comments(last: 19) { nodes { ${THREAD_COMMENT_FIELDS} } }
`;

/** The mergeable states GitHub documents; anything else is read as UNKNOWN, never as MERGEABLE. */
const MERGEABLE: ReadonlySet<unknown> = new Set(["MERGEABLE", "CONFLICTING", "UNKNOWN"]);

/** Commits listed per pull request, the newest ones: one GraphQL page. */
const MAX_COMMITS = 100;

/** Submitted reviews read to find the viewer's last one, the newest ones. */
const MAX_VIEWER_REVIEWS = 100;

/** Files GitHub's REST API sends at most for one commit or one comparison, in its first answer. */
const MAX_REST_DIFF_FILES = 300;

/** The GraphQL field of a pull request that `mapStack` and `lowestBelow` read. */
export const STACK_FIELD =
  "stack { number baseRefName entries(first: 100) { nodes { position pullRequest { number title state isDraft } } } }";

const PULL_QUERY = `
query PullPage($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed viewerDefaultMergeMethod
    autoMergeAllowed viewerPermission deleteBranchOnMerge
    defaultBranchRef { name }
    pullRequest(number: $number) {
      number title url body state isDraft mergeable reviewDecision isCrossRepository
      createdAt updatedAt additions deletions changedFiles
      headRefName baseRefName headRefOid viewerDidAuthor viewerCanUpdate
      viewerCanClose viewerCanReopen viewerCanDeleteHeadRef
      headRef { id }
      author { login }
      autoMergeRequest { mergeMethod enabledBy { login } }
      ${STACK_FIELD}
      baseRef { associatedPullRequests(states: OPEN, first: 5) { nodes { number title } } }
      labels(first: 100) { nodes { name color } }
      assignees(first: 100) { nodes { login } }
      reviewRequests(first: 50) {
        nodes { requestedReviewer { __typename ... on User { login } ... on Team { name } } }
      }
      latestReviews(first: 50) { nodes { author { login } state } }
      submittedReviews: reviews(last: ${MAX_VIEWER_REVIEWS}, states: [APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED]) {
        nodes { author { login } commit { oid } }
      }
      forcePushes: timelineItems(last: 50, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT]) {
        nodes {
          ... on HeadRefForcePushedEvent { createdAt actor { login } beforeCommit { oid } afterCommit { oid } }
        }
      }
      closingIssuesReferences(first: 20) { nodes { ${LINK_FIELDS} } }
      files(first: 100) { nodes { path viewerViewedState } pageInfo { hasNextPage endCursor } }
      comments(first: 50) { nodes { author { login } body createdAt url } }
      reviews(first: 50) { nodes { author { login } state body submittedAt url } }
      ${PENDING_REVIEW_FIELD}
      reviewThreads(first: 100) {
        nodes { ${THREAD_FIELDS} }
        pageInfo { hasNextPage endCursor }
      }
      commitList: commits(last: ${MAX_COMMITS}) {
        totalCount
        nodes {
          commit {
            oid messageHeadline committedDate
            authors(first: 1) { nodes { name user { login } } }
            statusCheckRollup { state }
          }
        }
      }
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              state
              contexts(first: 100) {
                totalCount
                nodes {
                  __typename
                  ... on CheckRun { name status conclusion detailsUrl }
                  ... on StatusContext { context state targetUrl }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

/** Further pages of a pull request's files, for the viewer's viewed marks. */
const PULL_FILES_QUERY = `
query PullFiles($owner: String!, $name: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      files(first: 100, after: $after) { nodes { path viewerViewedState } pageInfo { hasNextPage endCursor } }
    }
  }
}`;

const PULL_THREADS_QUERY = `
query PullThreads($owner: String!, $name: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        nodes { ${THREAD_FIELDS} }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

function mapComment(node: Json): PullComment {
  return {
    author: node.author?.login ?? null,
    body: node.body ?? "",
    createdAt: node.createdAt ?? node.submittedAt ?? "",
    url: node.url,
  };
}

function pendingReviewNode(pull: Json): Json {
  return pull.pendingReviews?.nodes?.find((node: Json) => node?.viewerDidAuthor === true);
}

async function readPendingReview(pull: Json): Promise<PendingPullReview | null> {
  const review = pendingReviewNode(pull);
  if (!review) return null;
  let page = review.comments;
  const comments: Json[] = [...(page.nodes ?? [])];
  while (page.pageInfo?.hasNextPage) {
    const payload = await graphql(
      `query PendingReviewComments($id: ID!, $after: String!) {
        node(id: $id) { ... on PullRequestReview {
          body state pullRequest { headRefOid }
          comments(first: 100, after: $after) { ${PENDING_COMMENTS_FIELDS} }
        } }
      }`,
      { id: review.id, after: page.pageInfo.endCursor },
    );
    const node = payload.data?.node;
    page = node?.comments;
    if (!page || payload.errors?.length) throw new Error("Could not read the pending review comments");
    checkReviewHead(node.pullRequest.headRefOid, pull.headRefOid);
    if (node.state !== "PENDING" || node.body !== review.body || page.totalCount !== review.comments.totalCount) {
      throw new PullChanged("The pending review changed while reading its comments");
    }
    comments.push(...(page.nodes ?? []));
  }
  const body = review.body ?? "";
  const commentCount = review.comments.totalCount;
  if (new Set(comments.map(({ id }) => id)).size !== commentCount) {
    throw new PullChanged("The pending review changed while reading its comments");
  }
  const revision = createHash("sha256")
    .update(JSON.stringify([body, commentCount, comments.map(({ id, body }) => [id, body])]))
    .digest("hex");
  return { id: review.id, head: review.commit?.oid ?? null, body, commentCount, revision };
}

/** A commit of the pull request, linked to its page within the pull request on GitHub. */
function mapCommit(pullUrl: string, node: Json): PullCommit {
  const author = node.commit?.authors?.nodes?.[0];
  return {
    sha: node.commit.oid,
    subject: node.commit.messageHeadline ?? "",
    author: author?.user?.login ?? author?.name ?? null,
    date: node.commit.committedDate ?? "",
    url: `${pullUrl}/commits/${node.commit.oid}`,
    checks: checkState(node.commit.statusCheckRollup?.state),
  };
}

/** Express a check run or a commit status in the status and conclusion words of a workflow run. */
function mapCheck(node: Json): PullCheck {
  if (node.__typename === "CheckRun") {
    return {
      name: node.name,
      status: String(node.status).toLowerCase(),
      conclusion: node.conclusion ? String(node.conclusion).toLowerCase() : null,
      url: node.detailsUrl ?? null,
    };
  }
  const waiting = node.state === "PENDING" || node.state === "EXPECTED";
  return {
    name: node.context,
    status: waiting ? "in_progress" : "completed",
    conclusion: waiting ? null : node.state === "SUCCESS" ? "success" : "failure",
    url: node.targetUrl ?? null,
  };
}

/**
 * The merge methods a repository allows, the viewer's default first, from its GraphQL fields
 * `mergeCommitAllowed`, `squashMergeAllowed`, `rebaseMergeAllowed` and `viewerDefaultMergeMethod`.
 */
export function mergeMethodsOf(repository: Json): MergeMethod[] {
  const allowed: MergeMethod[] = [];
  // only a method GitHub says yes to is offered; a missing or odd answer is a no
  if (repository.mergeCommitAllowed === true) allowed.push("merge");
  if (repository.squashMergeAllowed === true) allowed.push("squash");
  if (repository.rebaseMergeAllowed === true) allowed.push("rebase");
  const preferred = String(repository.viewerDefaultMergeMethod ?? "").toLowerCase();
  return allowed.sort((a, b) => Number(b === preferred) - Number(a === preferred));
}

/**
 * Who is asked to review and who has, one entry each, the author left out. A review asked for
 * again counts as requested.
 */
export function reviewersOf(pull: Json): PullReviewer[] {
  const reviewers = new Map<string, PullReviewer>();
  for (const review of pull.latestReviews?.nodes ?? []) {
    const name = review.author?.login;
    if (typeof name === "string" && VERDICTS.has(review.state)) {
      reviewers.set(`false ${name}`, { name, team: false, state: review.state });
    }
  }
  for (const request of pull.reviewRequests?.nodes ?? []) {
    const who = request.requestedReviewer;
    const name = who?.__typename === "Team" ? who.name : who?.login;
    const team = who?.__typename === "Team";
    if (typeof name === "string") reviewers.set(`${team} ${name}`, { name, team, state: "REQUESTED" });
  }
  const author = pull.author?.login;
  return [...reviewers.values()].filter((reviewer) => reviewer.team || reviewer.name !== author);
}

function mapLink(node: Json): IssueLink {
  return {
    kind: "issue",
    slug: node.repository?.nameWithOwner ?? "",
    number: node.number,
    title: node.title,
    url: node.url,
    state: node.state,
  };
}

/**
 * A file of a REST diff (a pull request's, a commit's or a comparison's). `page` is the GitHub page
 * that shows that diff, which anchors each file by the SHA-256 of its path.
 */
function mapFile(file: Json, page: string, viewed: unknown, fullPull = false): PullFile {
  const anchor = createHash("sha256").update(file.filename).digest("hex");
  const mapped: PullFile = {
    path: file.filename,
    ...(file.previous_filename ? { from: file.previous_filename } : {}),
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    patch: file.patch ?? null,
    url: `${page}#diff-${anchor}`,
    viewed: VIEWED.has(viewed) ? (viewed as PullFile["viewed"]) : "UNVIEWED",
  };
  if (fullPull && mapped.patch && completeReviewPatch(mapped)) {
    mapped.reviewPatchId = createHash("sha256").update(mapped.patch).digest("hex");
  }
  return mapped;
}

/**
 * The head commit at the last review `viewer` submitted, among the newest submitted reviews; a
 * pending review is their unsent draft, so it is not one.
 */
export function reviewedShaOf(pull: Json, viewer: string | null): string | null {
  if (!viewer) return null;
  const mine = (pull.submittedReviews?.nodes ?? []).filter((review: Json) => review.author?.login === viewer);
  return mine.at(-1)?.commit?.oid ?? null;
}

/**
 * Convert the GraphQL answer for one pull request, plus its REST file list, into a PullDetail.
 * `viewed` holds the viewed state of each file by path, as GraphQL gives it; `viewer` is the
 * login of the signed-in user.
 */
export function mapPull(
  slug: string,
  repository: Json,
  files: Json[],
  viewed: ReadonlyMap<string, unknown> = new Map(),
  viewer: string | null = null,
  pendingReview: PendingPullReview | null = null,
): PullDetail {
  const pull = repository.pullRequest;
  const rollup = pull.commits?.nodes?.[0]?.commit?.statusCheckRollup ?? null;
  const checkNodes = rollup?.contexts?.nodes ?? [];
  const allowed = mergeMethodsOf(repository);
  const autoMethod = String(pull.autoMergeRequest?.mergeMethod ?? "").toLowerCase();
  // GitHub stacks no pull request of a fork, and one from the default branch is not work to stack on
  const stackable =
    pull.state === "OPEN" &&
    !pull.stack &&
    pull.isCrossRepository !== true &&
    pull.baseRefName !== repository.defaultBranchRef?.name;

  return {
    slug,
    number: pull.number,
    title: pull.title,
    url: pull.url,
    body: pull.body ?? "",
    state: pull.state,
    isDraft: pull.isDraft,
    author: pull.author?.login ?? null,
    viewerIsAuthor: Boolean(pull.viewerDidAuthor),
    can: {
      edit: pull.viewerCanUpdate === true,
      close: pull.viewerCanClose === true,
      reopen: pull.viewerCanReopen === true,
      deleteBranch: pull.state !== "OPEN" && Boolean(pull.headRef?.id) && pull.viewerCanDeleteHeadRef === true,
      push: PUSH.has(repository.viewerPermission),
      triage: TRIAGE.has(repository.viewerPermission),
    },
    headRef: pull.headRefName,
    baseRef: pull.baseRefName,
    crossRepository: pull.isCrossRepository === true,
    stack: mapStack(pull),
    stackableOn: stackable
      ? (pull.baseRef?.associatedPullRequests?.nodes ?? []).map(({ number, title }: Json) => ({ number, title }))
      : [],
    deleteBranchOnMerge: repository.deleteBranchOnMerge === true,
    headSha: pull.headRefOid,
    mergeable: MERGEABLE.has(pull.mergeable) ? pull.mergeable : "UNKNOWN",
    reviewDecision: pull.reviewDecision ?? null,
    checks: checkState(rollup?.state),
    checkRuns: checkNodes.map(mapCheck),
    checkCount: rollup?.contexts?.totalCount ?? checkNodes.length,
    additions: pull.additions,
    deletions: pull.deletions,
    changedFiles: pull.changedFiles,
    createdAt: pull.createdAt,
    updatedAt: pull.updatedAt,
    comments: (pull.comments?.nodes ?? []).map(mapComment),
    reviews: (pull.reviews?.nodes ?? []).map((review: Json) => ({
      ...mapComment(review),
      state: review.state,
    })),
    pendingReview,
    threads: (pull.reviewThreads?.nodes ?? []).filter(Boolean).map((thread: Json) => {
      const comments = [
        ...new Map<string, Json>(
          [...(thread.comments?.nodes ?? []), ...(thread.replies?.nodes ?? [])]
            .filter(Boolean)
            .map((comment: Json) => [comment.id ?? comment.url, comment]),
        ).values(),
      ];
      return {
        id: thread.id,
        path: thread.path,
        line: thread.isOutdated ? null : (thread.line ?? null),
        side: thread.diffSide ?? "RIGHT",
        isResolved: thread.isResolved,
        pending: thread.comments?.nodes?.[0]?.state === "PENDING",
        canReply: thread.viewerCanReply === true,
        canResolve: thread.viewerCanResolve === true,
        canReopen: thread.viewerCanUnresolve === true,
        omittedReplies: Math.max(0, (thread.comments?.totalCount ?? comments.length) - comments.length),
        comments: comments.map((comment) => ({ ...mapComment(comment), pending: comment.state === "PENDING" })),
      };
    }),
    commits: (pull.commitList?.nodes ?? []).map((node: Json) => mapCommit(pull.url, node)),
    commitCount: pull.commitList?.totalCount ?? 0,
    forcePushes: (pull.forcePushes?.nodes ?? []).map(
      (node: Json): PullForcePush => ({
        at: node.createdAt ?? "",
        by: node.actor?.login ?? null,
        // GitHub may no longer have a commit that was pushed over
        before: node.beforeCommit?.oid ?? null,
        after: node.afterCommit?.oid ?? null,
      }),
    ),
    files: files.map((file) => mapFile(file, `${pull.url}/files`, viewed.get(file.filename), true)),
    reviewedSha: reviewedShaOf(pull, viewer),
    mergeMethods: allowed,
    autoMergeAllowed: repository.autoMergeAllowed === true,
    autoMerge: pull.autoMergeRequest
      ? {
          method: (["merge", "squash", "rebase"] as const).find((method) => method === autoMethod) ?? "merge",
          by: pull.autoMergeRequest.enabledBy?.login ?? null,
        }
      : null,
    labels: (pull.labels?.nodes ?? []).map((label: Json) => ({ name: label.name, color: label.color })),
    assignees: (pull.assignees?.nodes ?? []).map((user: Json) => user.login),
    reviewers: reviewersOf(pull),
    closingIssues: (pull.closingIssuesReferences?.nodes ?? []).map(mapLink),
  };
}

/** Read the same file pages as the full diff, stopping early when checking one path. */
async function listPullFiles(slug: string, number: number, path?: string): Promise<Json[]> {
  const files: Json[] = [];
  for (let page = 1; page <= MAX_FILE_PAGES; page += 1) {
    const batch = (await restGet(null, `/repos/${slug}/pulls/${number}/files?per_page=100&page=${page}`)) as Json[];
    if (path) {
      const match = batch.find((file) => file.filename === path);
      if (match) return [match];
    } else files.push(...batch);
    if (batch.length < 100) break;
  }
  return files;
}

/** Fetch everything the pull request page shows. */
export async function fetchPull(slug: string, number: number): Promise<PullDetail> {
  const [owner, name] = slug.split("/");
  const [payload, files] = await Promise.all([
    graphql(PULL_QUERY, { owner, name, number }),
    listPullFiles(slug, number),
  ]);
  const repository = payload.data.repository;
  if (!repository?.pullRequest) {
    throw new Error(payload.errors?.[0]?.message ?? "Pull request not found");
  }
  // the viewed marks of files past the first page, as many pages as the REST list read
  const viewed = new Map<string, unknown>();
  let page = repository.pullRequest.files;
  for (let read = 1; page; read += 1) {
    for (const node of page.nodes ?? []) viewed.set(node.path, node.viewerViewedState);
    if (!page.pageInfo?.hasNextPage || read >= MAX_FILE_PAGES) break;
    const more = await graphql(PULL_FILES_QUERY, { owner, name, number, after: page.pageInfo.endCursor });
    page = more.data?.repository?.pullRequest?.files;
  }
  const pull = repository.pullRequest;
  const threads: Json[] = [...(pull.reviewThreads?.nodes ?? [])];
  page = pull.reviewThreads;
  while (page?.pageInfo?.hasNextPage) {
    const more = await graphql(PULL_THREADS_QUERY, { owner, name, number, after: page.pageInfo.endCursor });
    page = more.data?.repository?.pullRequest?.reviewThreads;
    if (!page) throw new Error(more.errors?.[0]?.message ?? "Could not read the pull request's review threads");
    threads.push(...(page.nodes ?? []));
  }
  return mapPull(
    slug,
    { ...repository, pullRequest: { ...pull, reviewThreads: { nodes: threads } } },
    files,
    viewed,
    payload.data.viewer?.login ?? null,
    await readPendingReview(pull),
  );
}

/**
 * What changed in one commit (`base` null), or from commit `base` to commit `head`, file by file.
 * A `base` that `head` does not build on (the branch was rewritten since) is refused, as its diff
 * would mix in changes from elsewhere.
 */
export async function pullChanges(slug: string, head: string, base: string | null): Promise<PullChanges> {
  if (base === null) {
    // not cached by ETag: a commit never changes, and the browser keeps the answer
    const commit = await restGet(null, `/repos/${slug}/commits/${head}`);
    const files: Json[] = commit.files ?? [];
    return {
      base: commit.parents?.[0]?.sha ?? null,
      head,
      files: files.map((file) => mapFile(file, commit.html_url, undefined)),
      truncated: files.length >= MAX_REST_DIFF_FILES,
    };
  }
  const compare = await restGet(null, `/repos/${slug}/compare/${base}...${head}`);
  if (compare.status !== "ahead" && compare.status !== "identical") {
    throw new Error(`${head.slice(0, 7)} does not build on ${base.slice(0, 7)}; the branch was rewritten since`);
  }
  const files: Json[] = compare.files ?? [];
  return {
    base,
    head,
    files: files.map((file) => mapFile(file, compare.html_url, undefined)),
    truncated: files.length >= MAX_REST_DIFF_FILES,
  };
}

/** What the writes below need to know about a pull request, read fresh from GitHub. */
async function pullNode(slug: string, number: number): Promise<Json> {
  const [owner, name] = slug.split("/");
  const payload = await graphql(
    `query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        defaultBranchRef { name }
        pullRequest(number: $number) {
          id state isDraft headRefName viewerCanDeleteHeadRef headRef { id }
          headRepository { nameWithOwner }
        }
      }
    }`,
    { owner, name, number },
  );
  const repository = payload.data?.repository;
  if (!repository?.pullRequest)
    throw new Error(payload.errors?.[0]?.message ?? `No pull request #${number} in ${slug}`);
  return { ...repository.pullRequest, defaultBranch: repository.defaultBranchRef?.name ?? null };
}

/** Run a GraphQL mutation and fail with GitHub's reason when it was refused. */
async function mutate(query: string, variables: Record<string, unknown>, field: string, refused: string) {
  const payload = await graphql(query, variables);
  // a refused mutation can still answer with data, holding null
  if (payload.errors?.length || !payload.data?.[field]) throw new Error(payload.errors?.[0]?.message ?? refused);
}

/** Mark a pull request ready for review (`draft` false), or turn it back into a draft. */
export async function setPullDraft(slug: string, number: number, draft: boolean): Promise<void> {
  const pull = await pullNode(slug, number);
  if (pull.state !== "OPEN") throw new Error("Only an open pull request can change between draft and ready");
  if (pull.isDraft === draft) return;
  const field = draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview";
  await mutate(
    `mutation($id: ID!) { ${field}(input: { pullRequestId: $id }) { pullRequest { id } } }`,
    { id: pull.id },
    field,
    "GitHub did not change the draft state",
  );
}

/** The pull request, or one it depends on, is no longer as the page showed it, so nothing was done. */
export class PullChanged extends Error {}

/**
 * Change the base branch of an open pull request from `was`, the one the page showed, to `base`
 * (ADR 0035). Whatever would merge it without asking again was set for the old base, so `stopWaiting`
 * (which says whether it stopped anything, and throws when one is merging it now) is called and
 * GitHub's auto-merge is turned off before the change is sent. Returns a note for the user when one
 * of them was.
 */
export async function changePullBase(
  slug: string,
  number: number,
  base: string,
  was: string,
  stopWaiting: () => boolean,
): Promise<string | undefined> {
  const path = `/repos/${slug}/pulls/${number}`;
  const pull = await restGet(null, path);
  if (pull.state !== "open") throw new Refusal("Only an open pull request can change its base branch");
  if (pull.base?.ref !== was) {
    throw new PullChanged("The pull request's base branch changed. Review the current base and choose again.");
  }
  if (base === was) throw new Refusal(`It already goes into ${base}`);
  if (pull.stack) throw new Refusal("It is in a GitHub stack, which sets its base branch; unstack it first");
  if (pull.head?.ref === base && pull.head?.repo?.full_name?.toLowerCase() === slug.toLowerCase()) {
    throw new Refusal("That is the branch of the pull request itself");
  }
  let stopped = stopWaiting();
  const note = () => (stopped ? "it no longer merges by itself; set that again if you still want it" : undefined);
  try {
    // first, as one left on could merge it into the new base before it is turned off
    if (pull.auto_merge) {
      await disablePullAutoMerge(slug, number);
      stopped = true;
    }
    await restSend("PATCH", path, { base });
  } catch (error) {
    if (!stopped) throw error;
    throw new Error(`${error instanceof Error ? error.message : String(error)}. Also, ${note()}`);
  } finally {
    recentPulls.delete(`${slug}#${number}`);
  }
  return note();
}

/** Request a branch update after checking the base the user confirmed. GitHub checks the head. */
export async function updatePullBranch(slug: string, number: number, headSha: string, baseRef: string): Promise<void> {
  const path = `/repos/${slug}/pulls/${number}`;
  const pull = await restGet(null, path);
  if (pull.base?.ref !== baseRef) {
    throw new PullChanged("The pull request's base branch changed. Review the current base and confirm again.");
  }
  await restSend("PUT", `${path}/update-branch`, { expected_head_sha: headSha });
}

const REVIEWS_QUERY = `
query PullReviewers($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      author { login }
      latestReviews(first: 50) { nodes { state author { __typename login } } }
      reviewRequests(first: 50) { nodes { requestedReviewer { ... on User { login } } } }
    }
  }
}`;

/**
 * Ask the people whose latest review requested changes or only commented to review again, as
 * GitHub's re-request button does (issue #106). Returns their logins; throws when there is nobody
 * to ask. Bots, the author and those already asked are left out.
 */
export async function reRequestReviews(slug: string, number: number): Promise<string[]> {
  const [owner, name] = slug.split("/");
  const pull = (await graphql(REVIEWS_QUERY, { owner, name, number })).data?.repository?.pullRequest;
  if (!pull) throw new Error("Pull request not found");
  const author = String(pull.author?.login ?? "").toLowerCase();
  const asked = new Set(
    (pull.reviewRequests?.nodes ?? []).map((node: Json) => String(node?.requestedReviewer?.login ?? "").toLowerCase()),
  );
  const logins = (pull.latestReviews?.nodes ?? [])
    .filter(
      (review: Json) =>
        (review?.state === "CHANGES_REQUESTED" || review?.state === "COMMENTED") &&
        review.author?.__typename === "User" &&
        typeof review.author.login === "string",
    )
    .map((review: Json) => review.author.login as string)
    .filter((login: string) => login.toLowerCase() !== author && !asked.has(login.toLowerCase()));
  if (logins.length === 0) throw new Error("Nobody who reviewed it can be asked again");
  await changeReviewers(slug, number, logins, []);
  return logins;
}

/** Pull requests asked about in one query of fetchBehind. */
const BEHIND_PER_QUERY = 20;

/**
 * How many commits each pull request's branch is behind its base, by lower-cased `slug#number`;
 * null when GitHub could not compare them (the base branch is gone). Its head is compared as
 * `refs/pull/N/head`, which also covers pull requests from forks. 20 pull requests per query.
 */
export async function fetchBehind(pulls: { slug: string; number: number }[]): Promise<Record<string, number | null>> {
  const behind: Record<string, number | null> = {};
  for (let start = 0; start < pulls.length; start += BEHIND_PER_QUERY) {
    const chunk = pulls.slice(start, start + BEHIND_PER_QUERY);
    const variables: Record<string, unknown> = {};
    const parameters: string[] = [];
    const fields = chunk.map(({ slug, number }, index) => {
      const [owner, name] = slug.split("/");
      Object.assign(variables, { [`o${index}`]: owner, [`n${index}`]: name, [`k${index}`]: number });
      variables[`h${index}`] = `refs/pull/${number}/head`;
      parameters.push(`$o${index}: String!, $n${index}: String!, $k${index}: Int!, $h${index}: String!`);
      return `p${index}: repository(owner: $o${index}, name: $n${index}) { pullRequest(number: $k${index}) { baseRef { compare(headRef: $h${index}) { behindBy } } } }`;
    });
    const payload = await graphql(`query PullsBehind(${parameters.join(", ")}) { ${fields.join(" ")} }`, variables);
    // one that GitHub could not read comes back null, with an error naming it; the others still count
    if (!payload.data) throw new Error(payload.errors?.[0]?.message ?? "GitHub did not compare the branches");
    chunk.forEach(({ slug, number }, index) => {
      const count = payload.data[`p${index}`]?.pullRequest?.baseRef?.compare?.behindBy;
      behind[`${slug.toLowerCase()}#${number}`] = typeof count === "number" ? count : null;
    });
  }
  return behind;
}

/**
 * Close a pull request without merging it, or reopen a closed one, then post `comment` when there
 * is one. The state goes first, as for issues, so trying again never posts the comment twice.
 */
export async function setPullState(
  slug: string,
  number: number,
  state: "closed" | "open",
  comment = "",
): Promise<void> {
  await changeStateWithComment(
    slug,
    number,
    () => restSend("PATCH", `/repos/${slug}/pulls/${number}`, { state }),
    comment,
    `${state === "closed" ? "Closed" : "Reopened"} #${number}`,
  );
}

/** Open pull requests GitHub would close if a branch went. */
export interface BranchUse {
  /** Into the branch, in the repo that holds it. */
  onto: number;
  /** From the branch, into the repo of the pull request. */
  from: number;
}

/** Why open pull requests keep a branch, or null when none use it. */
export function branchInUse({ onto, from }: BranchUse): string | null {
  if (onto > 0) return `${onto} open pull request${onto === 1 ? " targets" : "s target"} it`;
  if (from > 0) return `${from} other open pull request${from === 1 ? " comes" : "s come"} from it`;
  return null;
}

/**
 * The open pull requests that use `branch` of `headRepo` (the repo itself, or a fork): those into
 * it, and those from it into `slug`. Throws when GitHub does not say.
 */
async function openPullsOn(slug: string, headRepo: string, branch: string): Promise<BranchUse> {
  const [owner, name] = slug.split("/");
  const [headOwner, headName] = headRepo.split("/");
  const payload = await graphql(
    `query($owner: String!, $name: String!, $headOwner: String!, $headName: String!, $branch: String!) {
      head: repository(owner: $headOwner, name: $headName) {
        pullRequests(states: OPEN, baseRefName: $branch, first: 1) { totalCount }
      }
      base: repository(owner: $owner, name: $name) {
        pullRequests(states: OPEN, headRefName: $branch, first: 100) { nodes { headRepository { nameWithOwner } } }
      }
    }`,
    { owner, name, headOwner, headName, branch },
  );
  const onto = payload.data?.head?.pullRequests?.totalCount;
  const from = payload.data?.base?.pullRequests?.nodes;
  if (typeof onto !== "number" || !Array.isArray(from))
    throw new Error(payload.errors?.[0]?.message ?? "GitHub did not say which pull requests use the branch");
  // a branch of the same name in another fork is another branch
  const same = (pull: Json) =>
    String(pull?.headRepository?.nameWithOwner ?? "").toLowerCase() === headRepo.toLowerCase();
  return { onto, from: from.filter(same).length };
}

/**
 * Delete the branch of a merged or closed pull request on GitHub. `branch` is the branch the page
 * showed; the default branch, a branch of a pull request still open, and a branch other open pull
 * requests use (GitHub would close them) are never deleted.
 */
export async function deletePullBranch(slug: string, number: number, branch: string): Promise<void> {
  const pull = await pullNode(slug, number);
  if (pull.headRefName !== branch) throw new Error(`The pull request's branch is ${pull.headRefName}, not ${branch}`);
  if (pull.state === "OPEN") throw new Error("The pull request is still open");
  if (!pull.headRef?.id) throw new Error(`${branch} is already deleted`);
  if (branch === pull.defaultBranch) throw new Error(`${branch} is the default branch`);
  if (pull.viewerCanDeleteHeadRef !== true) throw new Error(`GitHub does not let you delete ${branch}`);
  const inUse = branchInUse(await openPullsOn(slug, pull.headRepository?.nameWithOwner ?? slug, branch));
  if (inUse) throw new Error(`${branch} is still in use: ${inUse}`);
  await mutate(
    "mutation($id: ID!) { deleteRef(input: { refId: $id }) { clientMutationId } }",
    { id: pull.headRef.id },
    "deleteRef",
    "GitHub did not delete the branch",
  );
}

/** What decides whether the branch of a pull request just merged is deleted (ADR 0026). */
export interface MergedHead {
  merged: boolean;
  /** The branch is in a fork, not in the repo. */
  crossRepository: boolean;
  branch: string;
  defaultBranch: string | null;
  /** The branch's tip now; null when the branch is gone. */
  tip: string | null;
  canDelete: boolean;
  /** Open pull requests that use the branch, which GitHub would close if it went. */
  use: BranchUse;
}

/**
 * Why the branch of a pull request just merged at `headSha` stays on GitHub, or null when it can
 * go. The tip must still be the merged head, so a commit pushed since is never lost.
 */
export function keepBranchReason(head: MergedHead, headSha: string): string | null {
  if (!head.merged) return "the pull request is not merged";
  if (head.crossRepository) return "it is in a fork";
  if (head.tip === null) return "it was already deleted";
  if (head.branch === head.defaultBranch) return "it is the default branch";
  if (head.tip !== headSha) return "it has commits that were not merged";
  const inUse = branchInUse(head.use);
  if (inUse) return inUse;
  if (!head.canDelete) return "GitHub does not let you delete it";
  return null;
}

/** The commit id that, as a ref's new value, deletes the ref. */
const NO_COMMIT = "0".repeat(40);

/** Delete a branch on GitHub only if it is still at the verified tip. */
export async function deleteBranchAtTip(repo: string, branch: string, headSha: string): Promise<void> {
  await mutate(
    `mutation($repo: ID!, $ref: GitRefname!, $before: GitObjectID!, $after: GitObjectID!) {
      updateRefs(input: { repositoryId: $repo, refUpdates: [{ name: $ref, beforeOid: $before, afterOid: $after }] }) {
        clientMutationId
      }
    }`,
    { repo, ref: `refs/heads/${branch}`, before: headSha, after: NO_COMMIT },
    "updateRefs",
    "GitHub did not delete the branch",
  );
}

/**
 * Delete the branch of a pull request redpaw just merged at `headSha`, unless keepBranchReason
 * says to keep it. Never throws: the merge is done either way, so it answers with what happened,
 * for the action's summary.
 */
export async function deleteMergedBranch(slug: string, number: number, headSha: string): Promise<string> {
  const [owner, name] = slug.split("/");
  let branch = "";
  try {
    const payload = await graphql(
      `query($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) {
          id
          defaultBranchRef { name }
          deleteBranchOnMerge
          pullRequest(number: $number) {
            merged isCrossRepository headRefName viewerCanDeleteHeadRef
            headRef { id target { oid } }
          }
        }
      }`,
      { owner, name, number },
    );
    const repository = payload.data?.repository;
    const pull = repository?.pullRequest;
    if (!pull) throw new Error(payload.errors?.[0]?.message ?? `No pull request #${number} in ${slug}`);
    branch = pull.headRefName;
    // deleting it too would race GitHub's own delete
    // GitHub's own delete has rules of its own (protection, other pull requests), so it may keep it
    if (repository.deleteBranchOnMerge === true && pull.merged === true && pull.isCrossRepository !== true)
      return `left the branch ${branch} to GitHub's automatic delete`;
    // only a branch of the repo itself is ever deleted, so only its own pull requests are asked
    const use =
      pull.headRef && pull.isCrossRepository !== true ? await openPullsOn(slug, slug, branch) : { onto: 0, from: 0 };
    const reason = keepBranchReason(
      {
        merged: pull.merged === true,
        crossRepository: pull.isCrossRepository === true,
        branch,
        defaultBranch: repository.defaultBranchRef?.name ?? null,
        tip: pull.headRef?.target?.oid ?? null,
        canDelete: pull.viewerCanDeleteHeadRef === true,
        use,
      },
      headSha,
    );
    if (reason) return `kept the branch ${branch}: ${reason}`;
    await deleteBranchAtTip(repository.id, branch, headSha);
    return `deleted the branch ${branch}`;
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return `kept the branch${branch ? ` ${branch}` : ""}: ${why}`;
  }
}

/**
 * Turn on GitHub's "Automatically delete head branches" for a repo (ADR 0026), so GitHub deletes a
 * pull request's branch once it is merged, however it was merged. Needs admin rights.
 */
export async function turnOnBranchDeletion(slug: string): Promise<void> {
  const repo = await restSend("PATCH", `/repos/${slug}`, { delete_branch_on_merge: true });
  if (repo?.delete_branch_on_merge !== true) throw new Error("GitHub did not turn it on");
}

export const AUTO_MERGE_MUTATION = `
mutation($id: ID!, $method: PullRequestMergeMethod!, $head: GitObjectID!) {
  enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $method, expectedHeadOid: $head }) {
    pullRequest { number }
  }
}`;

/**
 * Turn on auto-merge: GitHub merges the pull request once its checks and reviews allow. `headSha`
 * is the head the page showed; GitHub refuses if the branch has moved since.
 */
export async function enablePullAutoMerge(
  slug: string,
  number: number,
  method: MergeMethod,
  headSha: string,
): Promise<void> {
  const pull = await pullNode(slug, number);
  try {
    await mutate(
      AUTO_MERGE_MUTATION,
      { id: pull.id, method: method.toUpperCase(), head: headSha },
      "enablePullRequestAutoMerge",
      "GitHub did not turn on auto-merge",
    );
  } catch (error) {
    // GitHub's own words for a pull request nothing holds back
    if (/clean status/i.test(String(error))) throw new Error("It can be merged now; merge it instead");
    throw error;
  }
}

/** Turn auto-merge off again. */
export async function disablePullAutoMerge(slug: string, number: number): Promise<void> {
  const pull = await pullNode(slug, number);
  await mutate(
    "mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { pullRequest { id } } }",
    { id: pull.id },
    "disablePullRequestAutoMerge",
    "GitHub did not turn off auto-merge",
  );
}

/** Ask people to review a pull request, and take back requests; only the changes are sent. */
export async function changeReviewers(slug: string, number: number, add: string[], remove: string[]): Promise<void> {
  const path = `/repos/${slug}/pulls/${number}/requested_reviewers`;
  if (add.length > 0) await restSend("POST", path, { reviewers: add });
  if (remove.length > 0) await restSend("DELETE", path, { reviewers: remove });
}

/**
 * Mark a file of a pull request viewed, or not, for the viewer on GitHub, as its "Viewed" checkbox
 * does there.
 */
export async function setFileViewed(slug: string, number: number, path: string, viewed: boolean): Promise<void> {
  const pull = await pullNode(slug, number);
  const field = viewed ? "markFileAsViewed" : "unmarkFileAsViewed";
  await mutate(
    `mutation($id: ID!, $path: String!) { ${field}(input: { pullRequestId: $id, path: $path }) { pullRequest { id } } }`,
    { id: pull.id, path },
    field,
    "GitHub did not change the viewed mark",
  );
}

/** Add a comment to the pull request's conversation. */
export async function commentOnPull(slug: string, number: number, body: string): Promise<void> {
  await restSend("POST", `/repos/${slug}/issues/${number}/comments`, { body });
}

/** Approve a pull request or request changes on it. GitHub requires a body when requesting changes. */
export async function reviewPull(
  slug: string,
  number: number,
  event: "APPROVE" | "REQUEST_CHANGES",
  body: string,
): Promise<void> {
  await restSend("POST", `/repos/${slug}/pulls/${number}/reviews`, { event, body });
}

/** Submit a conversation-level decision only when the viewer has no pending inline review. */
export async function reviewPullFromConversation(
  slug: string,
  number: number,
  event: "APPROVE" | "REQUEST_CHANGES",
  body: string,
): Promise<void> {
  const pull = await pullReviewState(slug, number);
  if (pendingReviewNode(pull)) throw new PullChanged("Submit your pending review from Files changed or on GitHub");
  await reviewPull(slug, number, event, body);
}

async function pullReviewState(slug: string, number: number): Promise<Json> {
  const [owner, name] = slug.split("/");
  const payload = await graphql(
    `query PullReviewState($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) { id state headRefOid baseRefOid baseRefName viewerDidAuthor ${PENDING_REVIEW_FIELD} }
      }
    }`,
    { owner, name, number },
  );
  const pull = payload.data?.repository?.pullRequest;
  if (payload.errors?.length || !pull) throw new Error(payload.errors?.[0]?.message ?? "Pull request not found");
  return pull;
}

function checkReviewHead(actual: string, shown: string): void {
  if (actual !== shown) throw new PullChanged("The pull request head changed. Review the latest changes first.");
}

function checkPendingReview(pull: Json, head: string, reviewId: string | null): void {
  checkReviewHead(pull.headRefOid, head);
  if (pull.state !== "OPEN") throw new Refusal("Inline reviews require an open pull request");
  const pending = pendingReviewNode(pull);
  if (pending && pending.commit?.oid !== head) {
    throw new PullChanged("Your pending review is on an earlier commit. Open it on GitHub.");
  }
  if ((pending?.id ?? null) !== reviewId)
    throw new PullChanged("Your pending review changed. Check it before retrying.");
}

/** Add a changed-line comment or a one-line replacement to the viewer's pending GitHub review. */
export async function addPullReviewLine(
  slug: string,
  number: number,
  head: string,
  reviewId: string | null,
  position: PullReviewLine,
  body: string,
  replacement: string | undefined,
): Promise<void> {
  const before = await pullReviewState(slug, number);
  checkPendingReview(before, head, reviewId);
  const { path, patchId, side, line } = position;
  const [raw] = await listPullFiles(slug, number, path);
  const file = raw && mapFile(raw, "", undefined, true);
  if (!file?.patch || !file.reviewPatchId)
    throw new Refusal("This diff does not support inline review here. Open it on GitHub.");
  if (file.reviewPatchId !== patchId) throw new PullChanged("The diff changed. Review the latest changes first.");
  const changed = parsePatch(file.patch).some((row) =>
    side === "RIGHT" ? row.kind === "add" && row.newLine === line : row.kind === "del" && row.oldLine === line,
  );
  if (!changed) throw new Refusal("This diff line does not support inline review here. Open it on GitHub.");
  let comment = body.trim();
  if (replacement !== undefined) {
    if (side !== "RIGHT" || /[\r\n]/.test(replacement)) {
      throw new Refusal("A suggestion must replace one added line");
    }
    // Make the fence longer than any run of backticks in the replacement.
    const fence = "`".repeat(Math.max(2, ...(replacement.match(/`+/g) ?? []).map((run) => run.length)) + 1);
    comment = `${comment ? `${comment}\n\n` : ""}${fence}suggestion\n${replacement}\n${fence}`;
  }
  if (!comment) throw new Refusal("The comment is empty");

  // The PR files endpoint is live. Check that neither side moved while reading it.
  const pull = await pullReviewState(slug, number);
  checkPendingReview(pull, head, reviewId);
  if (pull.baseRefOid !== before.baseRefOid || pull.baseRefName !== before.baseRefName) {
    throw new PullChanged("The pull request base changed. Review the latest changes first.");
  }
  const thread = { path, line, side, body: comment };
  if (reviewId) {
    await mutate(
      `mutation AddPendingReviewThread($input: AddPullRequestReviewThreadInput!) {
        addPullRequestReviewThread(input: $input) { thread { id } }
      }`,
      { input: { pullRequestReviewId: reviewId, ...thread } },
      "addPullRequestReviewThread",
      "GitHub did not add the review comment",
    );
  } else {
    // Create the draft with its first comment in the same mutation.
    await mutate(
      `mutation StartPendingReview($input: AddPullRequestReviewInput!) {
        addPullRequestReview(input: $input) { pullRequestReview { id } }
      }`,
      { input: { pullRequestId: pull.id, commitOID: head, threads: [thread] } },
      "addPullRequestReview",
      "GitHub did not start the pending review",
    );
  }
}

/** Submit the exact pending review the viewer confirmed, with their explicit decision. */
export async function submitPendingPullReview(
  slug: string,
  number: number,
  head: string,
  reviewId: string,
  revision: string,
  event: PullReviewEvent,
  body: string,
): Promise<void> {
  const pull = await pullReviewState(slug, number);
  checkPendingReview(pull, head, reviewId);
  if (pull.viewerDidAuthor && event !== "COMMENT")
    throw new Refusal("You can only comment when reviewing your own pull request");
  if ((await readPendingReview(pull))?.revision !== revision) {
    throw new PullChanged("The pending review changed. Check it before submitting it.");
  }
  await mutate(
    `mutation SubmitPendingReview($input: SubmitPullRequestReviewInput!) {
      submitPullRequestReview(input: $input) { pullRequestReview { id } }
    }`,
    { input: { pullRequestReviewId: reviewId, event, body: body.trim() } },
    "submitPullRequestReview",
    "GitHub did not submit the pending review",
  );
}

/** Reply to a published review thread, or change its resolution with GitHub's permissions. */
export async function changePullReviewThread(
  slug: string,
  number: number,
  head: string,
  id: string,
  action: "reply" | "resolve" | "reopen",
  body: string,
): Promise<void> {
  const payload = await graphql(
    `query ReviewThreadForWrite($id: ID!) {
      node(id: $id) {
        ... on PullRequestReviewThread {
          ${THREAD_PERMISSIONS} isResolved
          pullRequest { number headRefOid repository { nameWithOwner } }
          comments(first: 1) { nodes { fullDatabaseId state } }
        }
      }
    }`,
    { id },
  );
  const thread = payload.data?.node;
  if (payload.errors?.length) throw new Error(payload.errors[0].message);
  if (
    thread?.pullRequest?.number !== number ||
    thread.pullRequest.repository.nameWithOwner.toLowerCase() !== slug.toLowerCase()
  ) {
    throw new Refusal("This review thread does not belong to the pull request");
  }
  checkReviewHead(thread.pullRequest.headRefOid, head);
  const first = thread.comments?.nodes?.[0];
  if (first?.state !== "SUBMITTED") throw new Refusal("This review thread has not been published");
  if (action === "reply") {
    const commentId = String(first.fullDatabaseId ?? "");
    if (!thread.viewerCanReply || !/^[1-9]\d*$/.test(commentId))
      throw new Refusal("GitHub does not allow you to reply to this thread");
    if (!body.trim()) throw new Refusal("The reply is empty");
    await restSend("POST", `/repos/${slug}/pulls/${number}/comments/${commentId}/replies`, { body: body.trim() });
    return;
  }
  const resolve = action === "resolve";
  if (thread.isResolved === resolve) return;
  if (resolve ? !thread.viewerCanResolve : !thread.viewerCanUnresolve) {
    throw new Refusal(`GitHub does not allow you to ${action} this thread`);
  }
  const field = resolve ? "resolveReviewThread" : "unresolveReviewThread";
  await mutate(
    `mutation($id: ID!) { ${field}(input: { threadId: $id }) { thread { id } } }`,
    { id },
    field,
    `GitHub did not ${action} the review thread`,
  );
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Times the result of a stacked pull request's merge is read, for how long at most, and the wait before each read. */
const MERGE_RESULT_READS = 60;
const MERGE_RESULT_MS = 60_000;
const MERGE_RESULT_WAIT_MS = 1000;

/** GitHub took the merge but has not made it yet, so nothing that follows a merge may run. */
export class MergeNotDone extends Error {}

/**
 * Merge a pull request. `headSha` is the head commit the user was looking at; GitHub refuses the
 * merge if the branch has moved since, so nothing unseen is merged. One in a GitHub stack is merged
 * only when it is the lowest open one (ADR 0034). Throws MergeNotDone when GitHub took the merge
 * but had not made it within a minute.
 */
export async function mergePull(
  slug: string,
  number: number,
  method: MergeMethod,
  headSha: string,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<void> {
  const path = `/repos/${slug}/pulls/${number}`;
  const { stack } = await restGet(null, path);
  if (!stack) {
    await restSend("PUT", `${path}/merge`, { merge_method: method, sha: headSha });
    return;
  }
  // GitHub merges every open one below too, at heads the user was not shown
  const { pull_requests: members } = await restGet(null, `/repos/${slug}/stacks/${stack.number}`);
  const lowest = (members as Json[]).find((member) => member.state === "open");
  if (lowest && lowest.number !== number) throw new Error(stackedAbove(lowest.number));
  await mergeStacked(path, method, headSha, wait);
}

/** Why a pull request above the lowest open one of its stack, `lowest`, is not merged. */
export const stackedAbove = (lowest: number): string => `It is stacked on #${lowest}; merge #${lowest} first`;

/** The stack of a GraphQL pull request, or null when it is in none. */
export function mapStack(pull: Json): PullStack | null {
  if (!pull.stack) return null;
  const entries: Json[] = (pull.stack.entries?.nodes ?? []).filter((entry: Json) => entry?.pullRequest);
  return {
    number: pull.stack.number,
    base: pull.stack.baseRefName,
    pulls: entries
      .sort((a, b) => a.position - b.position)
      .map(({ pullRequest: { number, title, state, isDraft } }) => ({ number, title, state, isDraft })),
  };
}

/** The lowest open pull request of a GraphQL pull request's stack, or null when that is `number` itself or it has none. */
export function lowestBelow(pull: Json, number: number): number | null {
  const lowest = mapStack(pull)?.pulls.find((other) => other.state === "OPEN")?.number ?? number;
  return lowest === number ? null : lowest;
}

/** Merge with GitHub's asynchronous endpoint, the only one it takes for a stack, and wait for the result. */
async function mergeStacked(
  path: string,
  method: MergeMethod,
  headSha: string,
  wait: (ms: number) => Promise<void>,
): Promise<void> {
  const body = { merge_method: method, merge_action: "direct_merge", sha: headSha };
  let result = await restSend("PUT", `${path}/merge-async`, body);
  const uuid = result.details?.uuid;
  const until = Date.now() + MERGE_RESULT_MS;
  for (let read = 0; result.status === "pending" && read < MERGE_RESULT_READS && Date.now() < until; read += 1) {
    await wait(MERGE_RESULT_WAIT_MS);
    // a read that fails says nothing about the merge, which GitHub already took
    result = await restGet(null, `${path}/merge-async/${uuid}`).catch(() => result);
  }
  if (result.status === "merged") return;
  if (result.status === "pending") throw new MergeNotDone("GitHub is still merging it; look again in a moment");
  if (result.status === "enqueued") throw new MergeNotDone("It is in GitHub's merge queue, which merges it later");
  throw new Error(result.details?.message ?? "GitHub did not merge it");
}

/** Times `mergeable` is read while GitHub is still working it out, and the wait between. */
const MERGEABLE_READS = 3;
const MERGEABLE_WAIT_MS = 2000;

/**
 * Merge a pull request from its page, after asking GitHub again whether it conflicts with its
 * base: the page may have been read before the base moved, or before GitHub had worked it out.
 * One GitHub still has no answer for after a few reads is left to the merge itself to refuse.
 */
export async function mergeCheckedPull(
  slug: string,
  number: number,
  method: MergeMethod,
  headSha: string,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<void> {
  for (let read = 1; ; read += 1) {
    // revalidated by ETag, so an answer GitHub has changed since is read, not one kept from before
    const pull = await restGet(null, `/repos/${slug}/pulls/${number}`);
    if (pull.head?.sha !== headSha) throw new Error("It has new commits since the page was read; look again");
    if (pull.mergeable === false) throw new Error("This branch has conflicts with the base branch; resolve them first");
    if (pull.mergeable === true || read === MERGEABLE_READS) break;
    await wait(MERGEABLE_WAIT_MS);
  }
  await mergePull(slug, number, method, headSha, wait);
}

/** What a merged pull request says about its branches, for the local clean-up after a merge. */
export interface MergedPullBranches {
  headRef: string;
  baseRef: string;
  /** The head is a branch of a fork. */
  crossRepository: boolean;
}

/** The head and base branch names of a pull request, or null when they cannot be read. Never throws. */
export async function readPullBranches(slug: string, number: number): Promise<MergedPullBranches | null> {
  try {
    const pull = await restGet(null, `/repos/${slug}/pulls/${number}`);
    const headRef = pull.head?.ref;
    const baseRef = pull.base?.ref;
    if (typeof headRef !== "string" || typeof baseRef !== "string") return null;
    return { headRef, baseRef, crossRepository: pull.head?.repo?.full_name?.toLowerCase() !== slug.toLowerCase() };
  } catch {
    return null;
  }
}

/** Merge bases already asked for, by "slug base...head"; they never change for the same two commits. */
const mergeBases = new Map<string, string>();
const MAX_MERGE_BASES = 200;

/** Heads of pull requests read in the last minute, so the pictures of one page share one request. */
const recentPulls = new Map<string, { at: number; pull: Json }>();
const RECENT_PULL_MS = 60_000;

/**
 * The commits a pull request's diff is between: where its branch left the base branch, and its
 * head. `head` is the head the caller saw, whose diff it shows also after a push; a remembered pull
 * request with another head is read again.
 */
async function pullSides(
  slug: string,
  number: number,
  head: string | null,
): Promise<{ before: string; after: string }> {
  const id = `${slug}#${number}`;
  const recent = recentPulls.get(id);
  let pull: Json;
  if (recent && Date.now() - recent.at < RECENT_PULL_MS && (!head || recent.pull.head.sha === head)) pull = recent.pull;
  else {
    pull = await restGet(null, `/repos/${slug}/pulls/${number}`);
    if (recentPulls.size >= MAX_MERGE_BASES) recentPulls.clear();
    recentPulls.set(id, { at: Date.now(), pull: { base: { sha: pull.base.sha }, head: { sha: pull.head.sha } } });
  }
  const after = head ?? String(pull.head.sha);
  const key = `${slug} ${pull.base.sha}...${after}`;
  let base = mergeBases.get(key);
  if (!base) {
    const compare = await restGet(null, `/repos/${slug}/compare/${pull.base.sha}...${after}?per_page=1`);
    base = String(compare.merge_base_commit.sha);
    if (mergeBases.size >= MAX_MERGE_BASES) mergeBases.clear();
    mergeBases.set(key, base);
  }
  return { before: base, after };
}

/**
 * A picture or rich text file a pull request changed, before (at the merge base, under `from` when renamed) or after
 * (at its head), read through the contents API so private repos work. Pictures only, size capped.
 * `range` names the two commits instead, for the diff of one commit or of the commits since a review;
 * its `before` is null for a commit with no parent, where nothing exists before.
 */
export async function pullBlob(
  slug: string,
  number: number,
  file: string,
  from: string | null,
  side: "before" | "after",
  head: string | null = null,
  range: { before: string | null; after: string } | null = null,
): Promise<Buffer> {
  const name = side === "before" && from ? from : file;
  if (!blobType(name)) throw new Error(`Not a file the diff can show: ${name}`);
  return readPullFile(slug, number, name, side, head, range, MAX_BLOB_BYTES);
}

/**
 * The text of a file a pull request changed, whatever its kind, to show the unchanged lines around
 * its diff. Takes the same choices as `pullBlob`; refuses a large file, and one that is not text.
 */
export async function pullText(
  slug: string,
  number: number,
  file: string,
  from: string | null,
  side: "before" | "after",
  head: string | null = null,
  range: { before: string | null; after: string } | null = null,
): Promise<Buffer> {
  const name = side === "before" && from ? from : file;
  const bytes = await readPullFile(slug, number, name, side, head, range, MAX_TEXT_BYTES);
  // as git tells: a zero byte near the start
  if (bytes.subarray(0, 8000).includes(0)) throw new Error("It is not a text file");
  return bytes;
}

/** Read `name` on one side of a pull request, or of `range` (see `pullBlob`), up to `maxBytes`. */
async function readPullFile(
  slug: string,
  number: number,
  name: string,
  side: "before" | "after",
  head: string | null,
  range: { before: string | null; after: string } | null,
  maxBytes: number,
): Promise<Buffer> {
  // "." and ".." would change the path of the request to GitHub
  if (name.split("/").some((part) => part === "." || part === "..")) throw new Error(`Not a file path: ${name}`);
  const sides = range ?? (await pullSides(slug, number, head));
  const ref = sides[side];
  if (ref === null) throw new MissingFile(`${name} does not exist before this commit`);
  const encoded = name.split("/").map(encodeURIComponent).join("/");
  try {
    return await restDownload(
      `/repos/${slug}/contents/${encoded}?ref=${ref}`,
      maxBytes,
      false,
      "application/vnd.github.raw+json",
    );
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) {
      throw new MissingFile(`${name} does not exist ${side} this pull request`);
    }
    throw error;
  }
}

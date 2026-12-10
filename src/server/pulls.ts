/** One pull request in full, and the pull-request-level actions (ADR 0010). */

import { createHash } from "node:crypto";
import { blobType, MAX_BLOB_BYTES } from "../shared/files.ts";
import type {
  IssueLink,
  MergeMethod,
  PullChanges,
  PullCheck,
  PullComment,
  PullCommit,
  PullDetail,
  PullFile,
  PullForcePush,
  PullReviewer,
} from "../shared/types.ts";
import { MissingFile } from "./commits.ts";
import { checkState, GitHubError, graphql, type Json, restDownload, restGet, restSend } from "./github.ts";

/** Files fetched per pull request: three pages of 100. */
const MAX_FILE_PAGES = 3;

/** Repo permissions that may set labels, assignees and requested reviewers. */
const TRIAGE: ReadonlySet<unknown> = new Set(["TRIAGE", "WRITE", "MAINTAIN", "ADMIN"]);

/** The viewed states GitHub documents; anything else is read as UNVIEWED. */
const VIEWED: ReadonlySet<unknown> = new Set(["VIEWED", "UNVIEWED", "DISMISSED"]);

/** The review verdicts the reviewers list shows; a pending review is the viewer's unsent draft. */
const VERDICTS: ReadonlySet<unknown> = new Set(["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"]);

const LINK_FIELDS = "number title url state repository { nameWithOwner }";

/** The mergeable states GitHub documents; anything else is read as UNKNOWN, never as MERGEABLE. */
const MERGEABLE: ReadonlySet<unknown> = new Set(["MERGEABLE", "CONFLICTING", "UNKNOWN"]);

/** Commits listed per pull request, the newest ones: one GraphQL page. */
const MAX_COMMITS = 100;

/** Submitted reviews read to find the viewer's last one, the newest ones. */
const MAX_VIEWER_REVIEWS = 100;

/** Files GitHub's REST API sends at most for one commit or one comparison, in its first answer. */
const MAX_REST_DIFF_FILES = 300;

const PULL_QUERY = `
query PullPage($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed viewerDefaultMergeMethod
    autoMergeAllowed viewerPermission
    pullRequest(number: $number) {
      number title url body state isDraft mergeable reviewDecision
      createdAt updatedAt additions deletions changedFiles
      headRefName baseRefName headRefOid viewerDidAuthor viewerCanUpdate
      viewerCanClose viewerCanReopen viewerCanDeleteHeadRef
      headRef { id }
      author { login }
      autoMergeRequest { mergeMethod enabledBy { login } }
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
      reviewThreads(first: 100) {
        nodes {
          isResolved isOutdated path line diffSide
          comments(first: 20) { nodes { author { login } body createdAt url } }
        }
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

function mapComment(node: Json): PullComment {
  return {
    author: node.author?.login ?? null,
    body: node.body ?? "",
    createdAt: node.createdAt ?? node.submittedAt ?? "",
    url: node.url,
  };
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
function mapFile(file: Json, page: string, viewed: unknown): PullFile {
  const anchor = createHash("sha256").update(file.filename).digest("hex");
  return {
    path: file.filename,
    ...(file.previous_filename ? { from: file.previous_filename } : {}),
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    patch: file.patch ?? null,
    url: `${page}#diff-${anchor}`,
    viewed: VIEWED.has(viewed) ? (viewed as PullFile["viewed"]) : "UNVIEWED",
  };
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
): PullDetail {
  const pull = repository.pullRequest;
  const rollup = pull.commits?.nodes?.[0]?.commit?.statusCheckRollup ?? null;
  const allowed = mergeMethodsOf(repository);
  const autoMethod = String(pull.autoMergeRequest?.mergeMethod ?? "").toLowerCase();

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
      triage: TRIAGE.has(repository.viewerPermission),
    },
    headRef: pull.headRefName,
    baseRef: pull.baseRefName,
    headSha: pull.headRefOid,
    mergeable: MERGEABLE.has(pull.mergeable) ? pull.mergeable : "UNKNOWN",
    reviewDecision: pull.reviewDecision ?? null,
    checks: checkState(rollup?.state),
    checkRuns: (rollup?.contexts?.nodes ?? []).map(mapCheck),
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
    threads: (pull.reviewThreads?.nodes ?? []).map((thread: Json) => ({
      path: thread.path,
      line: thread.isOutdated ? null : (thread.line ?? null),
      side: thread.diffSide ?? "RIGHT",
      isResolved: thread.isResolved,
      comments: (thread.comments?.nodes ?? []).map(mapComment),
    })),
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
    files: files.map((file) => mapFile(file, `${pull.url}/files`, viewed.get(file.filename))),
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

/** Fetch everything the pull request page shows. */
export async function fetchPull(slug: string, number: number): Promise<PullDetail> {
  const [owner, name] = slug.split("/");
  const listFiles = async (): Promise<Json[]> => {
    const files: Json[] = [];
    for (let page = 1; page <= MAX_FILE_PAGES; page += 1) {
      // not cached: the list changes with every push, and a row per pull request would pile up
      const batch = (await restGet(null, `/repos/${slug}/pulls/${number}/files?per_page=100&page=${page}`)) as Json[];
      files.push(...batch);
      if (batch.length < 100) break;
    }
    return files;
  };
  const [payload, files] = await Promise.all([graphql(PULL_QUERY, { owner, name, number }), listFiles()]);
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
  return mapPull(slug, repository, files, viewed, payload.data.viewer?.login ?? null);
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

/** Close a pull request without merging it, or reopen a closed one. */
export async function setPullState(slug: string, number: number, state: "closed" | "open"): Promise<void> {
  await restSend("PATCH", `/repos/${slug}/pulls/${number}`, { state });
}

/**
 * Delete the branch of a merged or closed pull request on GitHub. `branch` is the branch the page
 * showed; the default branch, and a branch of a pull request still open, are never deleted.
 */
export async function deletePullBranch(slug: string, number: number, branch: string): Promise<void> {
  const pull = await pullNode(slug, number);
  if (pull.headRefName !== branch) throw new Error(`The pull request's branch is ${pull.headRefName}, not ${branch}`);
  if (pull.state === "OPEN") throw new Error("The pull request is still open");
  if (!pull.headRef?.id) throw new Error(`${branch} is already deleted`);
  if (branch === pull.defaultBranch) throw new Error(`${branch} is the default branch`);
  if (pull.viewerCanDeleteHeadRef !== true) throw new Error(`GitHub does not let you delete ${branch}`);
  await mutate(
    "mutation($id: ID!) { deleteRef(input: { refId: $id }) { clientMutationId } }",
    { id: pull.headRef.id },
    "deleteRef",
    "GitHub did not delete the branch",
  );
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

/**
 * Merge a pull request. `headSha` is the head commit the user was looking at; GitHub refuses the
 * merge if the branch has moved since, so nothing unseen is merged.
 */
export async function mergePull(slug: string, number: number, method: MergeMethod, headSha: string): Promise<void> {
  await restSend("PUT", `/repos/${slug}/pulls/${number}/merge`, { merge_method: method, sha: headSha });
}

/** Times `mergeable` is read while GitHub is still working it out, and the wait between. */
const MERGEABLE_READS = 3;
const MERGEABLE_WAIT_MS = 2000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
  await mergePull(slug, number, method, headSha);
}

/** Merge bases already asked for, by "slug base...head"; they never change for the same two commits. */
const mergeBases = new Map<string, string>();
const MAX_MERGE_BASES = 200;

/** Heads of pull requests read in the last minute, so the pictures of one page share one request. */
const recentPulls = new Map<string, { at: number; pull: Json }>();
const RECENT_PULL_MS = 60_000;

/**
 * The commits a pull request's diff is between: where its branch left the base branch, and its
 * head. `head` is the head the caller saw; a remembered pull request with another head is read again.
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
  const key = `${slug} ${pull.base.sha}...${pull.head.sha}`;
  let base = mergeBases.get(key);
  if (!base) {
    const compare = await restGet(null, `/repos/${slug}/compare/${pull.base.sha}...${pull.head.sha}?per_page=1`);
    base = String(compare.merge_base_commit.sha);
    if (mergeBases.size >= MAX_MERGE_BASES) mergeBases.clear();
    mergeBases.set(key, base);
  }
  return { before: base, after: pull.head.sha };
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
  // "." and ".." would change the path of the request to GitHub
  if (name.split("/").some((part) => part === "." || part === "..")) throw new Error(`Not a file path: ${name}`);
  const sides = range ?? (await pullSides(slug, number, head));
  const ref = sides[side];
  if (ref === null) throw new MissingFile(`${name} does not exist before this commit`);
  const encoded = name.split("/").map(encodeURIComponent).join("/");
  try {
    return await restDownload(
      `/repos/${slug}/contents/${encoded}?ref=${ref}`,
      MAX_BLOB_BYTES,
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

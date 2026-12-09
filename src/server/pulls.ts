/** One pull request in full, and the pull-request-level actions (ADR 0010). */

import { createHash } from "node:crypto";
import { blobType, MAX_BLOB_BYTES } from "../shared/files.ts";
import type { MergeMethod, PullCheck, PullComment, PullDetail, PullFile } from "../shared/types.ts";
import { MissingFile } from "./commits.ts";
import { checkState, GitHubError, graphql, type Json, restDownload, restGet, restSend } from "./github.ts";

/** Files fetched per pull request: three pages of 100. */
const MAX_FILE_PAGES = 3;

/** The mergeable states GitHub documents; anything else is read as UNKNOWN, never as MERGEABLE. */
const MERGEABLE: ReadonlySet<unknown> = new Set(["MERGEABLE", "CONFLICTING", "UNKNOWN"]);

const PULL_QUERY = `
query PullPage($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed viewerDefaultMergeMethod
    pullRequest(number: $number) {
      number title url body state isDraft mergeable reviewDecision
      createdAt updatedAt additions deletions changedFiles
      headRefName baseRefName headRefOid viewerDidAuthor
      author { login }
      comments(first: 50) { nodes { author { login } body createdAt url } }
      reviews(first: 50) { nodes { author { login } state body submittedAt url } }
      reviewThreads(first: 100) {
        nodes {
          isResolved isOutdated path line diffSide
          comments(first: 20) { nodes { author { login } body createdAt url } }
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

function mapComment(node: Json): PullComment {
  return {
    author: node.author?.login ?? null,
    body: node.body ?? "",
    createdAt: node.createdAt ?? node.submittedAt ?? "",
    url: node.url,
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

/** Convert the GraphQL answer for one pull request, plus its REST file list, into a PullDetail. */
export function mapPull(slug: string, repository: Json, files: Json[]): PullDetail {
  const pull = repository.pullRequest;
  const rollup = pull.commits?.nodes?.[0]?.commit?.statusCheckRollup ?? null;
  const allowed = mergeMethodsOf(repository);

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
    files: files.map((file): PullFile => {
      // github.com anchors each file of a diff by the SHA-256 of its path
      const anchor = createHash("sha256").update(file.filename).digest("hex");
      return {
        path: file.filename,
        ...(file.previous_filename ? { from: file.previous_filename } : {}),
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        patch: file.patch ?? null,
        url: `${pull.url}/files#diff-${anchor}`,
      };
    }),
    mergeMethods: allowed,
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
  return mapPull(slug, repository, files);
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
 */
export async function pullBlob(
  slug: string,
  number: number,
  file: string,
  from: string | null,
  side: "before" | "after",
  head: string | null = null,
): Promise<Buffer> {
  const name = side === "before" && from ? from : file;
  if (!blobType(name)) throw new Error(`Not a file the diff can show: ${name}`);
  // "." and ".." would change the path of the request to GitHub
  if (name.split("/").some((part) => part === "." || part === "..")) throw new Error(`Not a file path: ${name}`);
  const sides = await pullSides(slug, number, head);
  const encoded = name.split("/").map(encodeURIComponent).join("/");
  try {
    return await restDownload(
      `/repos/${slug}/contents/${encoded}?ref=${sides[side]}`,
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

/** One pull request in full, and the pull-request-level actions (ADR 0010). */

import { createHash } from "node:crypto";
import type {
  CheckState,
  MergeMethod,
  PullCheck,
  PullComment,
  PullDetail,
  PullFile,
} from "../shared/types.ts";
import { graphql, type Json, restGet, restSend } from "./github.ts";

/** Files fetched per pull request: three pages of 100. */
const MAX_FILE_PAGES = 3;

const PULL_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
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

/** Convert the GraphQL answer for one pull request, plus its REST file list, into a PullDetail. */
export function mapPull(slug: string, repository: Json, files: Json[]): PullDetail {
  const pull = repository.pullRequest;
  const rollup = pull.commits?.nodes?.[0]?.commit?.statusCheckRollup ?? null;
  const allowed: MergeMethod[] = [];
  if (repository.mergeCommitAllowed) allowed.push("merge");
  if (repository.squashMergeAllowed) allowed.push("squash");
  if (repository.rebaseMergeAllowed) allowed.push("rebase");
  const preferred = String(repository.viewerDefaultMergeMethod ?? "").toLowerCase();
  allowed.sort((a, b) => Number(b === preferred) - Number(a === preferred));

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
    mergeable: pull.mergeable,
    reviewDecision: pull.reviewDecision ?? null,
    checks: (rollup?.state ?? null) as CheckState,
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
      const batch = (await restGet(
        null,
        `/repos/${slug}/pulls/${number}/files?per_page=100&page=${page}`,
      )) as Json[];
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
export async function mergePull(
  slug: string,
  number: number,
  method: MergeMethod,
  headSha: string,
): Promise<void> {
  await restSend("PUT", `/repos/${slug}/pulls/${number}/merge`, { merge_method: method, sha: headSha });
}

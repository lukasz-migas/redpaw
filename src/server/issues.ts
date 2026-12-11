/** One issue in full, and the writes of its page (ADR 0014), including linking a branch to it (ADR 0017). */

import type { CloseReason, IssueDetail, IssueEvent, IssueLink, IssueLookup } from "../shared/types.ts";
import { graphql, type Json, restGet, restSend } from "./github.ts";

/**
 * Timeline items read per issue: the first few, for how it started, and the newest ones, for where
 * it stands. Anything between is left to GitHub.
 */
const TIMELINE_HEAD = 10;
const TIMELINE_TAIL = 90;

const LINK_FIELDS = "number title url state repository { nameWithOwner }";

const TIMELINE_TYPES = `itemTypes: [ISSUE_COMMENT, CLOSED_EVENT, REOPENED_EVENT, LABELED_EVENT, UNLABELED_EVENT,
                      ASSIGNED_EVENT, UNASSIGNED_EVENT, CROSS_REFERENCED_EVENT]`;

const TIMELINE_NODES = `
  __typename
  ... on IssueComment { author { login } body createdAt url }
  ... on ClosedEvent {
    actor { login } createdAt stateReason
    closer { __typename ... on PullRequest { ${LINK_FIELDS} } }
  }
  ... on ReopenedEvent { actor { login } createdAt }
  ... on LabeledEvent { actor { login } createdAt label { name color } }
  ... on UnlabeledEvent { actor { login } createdAt label { name color } }
  ... on AssignedEvent { actor { login } createdAt assignee { ... on Actor { login } } }
  ... on UnassignedEvent { actor { login } createdAt assignee { ... on Actor { login } } }
  ... on CrossReferencedEvent {
    actor { login } createdAt willCloseTarget
    source { __typename ... on Issue { ${LINK_FIELDS} } ... on PullRequest { ${LINK_FIELDS} } }
  }`;

/** Repo permissions that may set labels and assignees. */
const TRIAGE = new Set(["TRIAGE", "WRITE", "MAINTAIN", "ADMIN"]);
/** Repo permissions that may still comment on a locked issue. */
const WRITE = new Set(["WRITE", "MAINTAIN", "ADMIN"]);

const ISSUE_QUERY = `
query IssuePage($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    viewerPermission
    issueOrPullRequest(number: $number) {
      __typename
      ... on Issue {
        number title url body state stateReason locked createdAt updatedAt
        viewerCanUpdate viewerCanClose viewerCanReopen
        author { login }
        labels(first: 100) { nodes { name color } }
        assignees(first: 100) { nodes { login } }
        closedByPullRequestsReferences(first: 20, includeClosedPrs: true) { nodes { ${LINK_FIELDS} } }
        linkedBranches(first: 100) { nodes { ref { name } } }
        comments { totalCount }
        head: timelineItems(first: ${TIMELINE_HEAD}, ${TIMELINE_TYPES}) {
          totalCount
          nodes { ${TIMELINE_NODES} }
        }
        tail: timelineItems(last: ${TIMELINE_TAIL}, ${TIMELINE_TYPES}) {
          nodes { ${TIMELINE_NODES} }
        }
      }
    }
  }
}`;

function mapLink(node: Json): IssueLink {
  return {
    kind: node.__typename === "PullRequest" ? "pull" : "issue",
    slug: node.repository?.nameWithOwner ?? "",
    number: node.number,
    title: node.title,
    url: node.url,
    state: node.state,
  };
}

/** One timeline node as an event, or null for one the page does not show. */
function mapEvent(node: Json): IssueEvent | null {
  const base = { actor: node.actor?.login ?? node.author?.login ?? null, createdAt: node.createdAt ?? "" };
  switch (node.__typename) {
    case "IssueComment":
      return { ...base, kind: "comment", body: node.body ?? "", url: node.url };
    case "ClosedEvent":
      return {
        ...base,
        kind: "closed",
        reason: node.stateReason ?? null,
        closer: node.closer?.__typename === "PullRequest" ? mapLink(node.closer) : null,
      };
    case "ReopenedEvent":
      return { ...base, kind: "reopened" };
    case "LabeledEvent":
    case "UnlabeledEvent":
      if (!node.label) return null;
      return {
        ...base,
        kind: node.__typename === "LabeledEvent" ? "labeled" : "unlabeled",
        label: { name: node.label.name, color: node.label.color },
      };
    case "AssignedEvent":
    case "UnassignedEvent":
      if (!node.assignee?.login) return null;
      return {
        ...base,
        kind: node.__typename === "AssignedEvent" ? "assigned" : "unassigned",
        assignee: node.assignee.login,
      };
    case "CrossReferencedEvent":
      // a source the token cannot see comes back empty
      if (!node.source?.number) return null;
      return { ...base, kind: "referenced", source: mapLink(node.source), willClose: Boolean(node.willCloseTarget) };
    default:
      return null;
  }
}

function mapEvents(nodes: Json[]): IssueEvent[] {
  return nodes.map(mapEvent).filter((event): event is IssueEvent => event !== null);
}

/**
 * Join the first and the newest timeline items into one list. On a short timeline the two overlap
 * and the overlap is dropped; on a long one the items between are counted, with where they belong.
 */
export function mapTimeline(head: Json, tail: Json): Pick<IssueDetail, "timeline" | "timelineGap"> {
  const total: number = head?.totalCount ?? 0;
  const first: Json[] = head?.nodes ?? [];
  const last: Json[] = tail?.nodes ?? [];
  const overlap = Math.max(0, first.length + last.length - total);
  const hidden = Math.max(0, total - first.length - last.length);
  const before = mapEvents(first);
  return {
    timeline: [...before, ...mapEvents(last.slice(overlap))],
    timelineGap: hidden > 0 ? { after: before.length, count: hidden } : null,
  };
}

/** Convert the GraphQL answer for one issue (the repository node) into an IssueDetail. */
export function mapIssue(slug: string, repository: Json): IssueDetail {
  const issue = repository.issueOrPullRequest;
  const permission = String(repository.viewerPermission ?? "");
  return {
    slug,
    number: issue.number,
    title: issue.title,
    url: issue.url,
    body: issue.body ?? "",
    state: issue.state,
    stateReason: issue.stateReason ?? null,
    author: issue.author?.login ?? null,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    labels: (issue.labels?.nodes ?? []).map((label: Json) => ({ name: label.name, color: label.color })),
    assignees: (issue.assignees?.nodes ?? []).map((user: Json) => user.login),
    ...mapTimeline(issue.head, issue.tail),
    commentCount: issue.comments?.totalCount ?? 0,
    linkedPulls: (issue.closedByPullRequestsReferences?.nodes ?? []).map((node: Json) =>
      mapLink({ ...node, __typename: "PullRequest" }),
    ),
    // a branch deleted since it was linked has no ref
    linkedBranches: (issue.linkedBranches?.nodes ?? [])
      .map((node: Json) => node.ref?.name)
      .filter((name: unknown): name is string => typeof name === "string"),
    // a permission GitHub did not plainly grant is not given: only true is yes, and only false unlocked
    can: {
      comment: issue.locked === false || WRITE.has(permission),
      edit: issue.viewerCanUpdate === true,
      close: issue.viewerCanClose === true,
      reopen: issue.viewerCanReopen === true,
      label: TRIAGE.has(permission),
      assign: TRIAGE.has(permission),
    },
  };
}

/** Fetch everything the issue page shows, or word that the number belongs to a pull request. */
export async function fetchIssue(slug: string, number: number): Promise<IssueLookup> {
  const [owner, name] = slug.split("/");
  const payload = await graphql(ISSUE_QUERY, { owner, name, number });
  const repository = payload.data.repository;
  const found = repository?.issueOrPullRequest;
  if (found?.__typename === "PullRequest") return { pullRequest: true };
  if (!found) throw new Error(payload.errors?.[0]?.message ?? "Issue not found");
  return { issue: mapIssue(slug, repository) };
}

/** Add a comment to an issue. */
export async function commentOnIssue(slug: string, number: number, body: string): Promise<void> {
  await restSend("POST", `/repos/${slug}/issues/${number}/comments`, { body });
}

/**
 * The state of an issue or pull request changed, but the comment meant to go with it was not
 * posted. The change stays; only the comment is missing.
 */
export class CommentNotPosted extends Error {}

/**
 * Change the state of an issue or pull request (`change`), then post `comment` when there is one.
 * The state goes first, and setting a state it already has is no error to GitHub, so trying again
 * after a failure never posts the comment twice. `done` says what happened, such as "Closed #12",
 * for the error when only the comment failed.
 */
export async function changeStateWithComment(
  slug: string,
  number: number,
  change: () => Promise<unknown>,
  comment: string,
  done: string,
): Promise<void> {
  await change();
  if (!comment.trim()) return;
  try {
    await commentOnIssue(slug, number, comment);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new CommentNotPosted(`${done}, but the comment was not posted: ${reason}. Post it again as a comment.`);
  }
}

/** Close an issue as completed or not planned, then post `comment` when there is one. */
export async function closeIssue(slug: string, number: number, reason: CloseReason, comment = ""): Promise<void> {
  await changeStateWithComment(
    slug,
    number,
    () => restSend("PATCH", `/repos/${slug}/issues/${number}`, { state: "closed", state_reason: reason }),
    comment,
    `Closed #${number}`,
  );
}

/** Reopen a closed issue, then post `comment` when there is one. */
export async function reopenIssue(slug: string, number: number, comment = ""): Promise<void> {
  await changeStateWithComment(
    slug,
    number,
    () => restSend("PATCH", `/repos/${slug}/issues/${number}`, { state: "open" }),
    comment,
    `Reopened #${number}`,
  );
}

/**
 * Add and remove labels. Only the changes are sent, so a label someone else set in the meantime
 * stays.
 */
export async function changeLabels(slug: string, number: number, add: string[], remove: string[]): Promise<void> {
  if (add.length > 0) await restSend("POST", `/repos/${slug}/issues/${number}/labels`, { labels: add });
  for (const label of remove) {
    await restSend("DELETE", `/repos/${slug}/issues/${number}/labels/${encodeURIComponent(label)}`);
  }
}

/** Add and remove assignees; like labels, only the changes are sent. */
export async function changeAssignees(slug: string, number: number, add: string[], remove: string[]): Promise<void> {
  if (add.length > 0) await restSend("POST", `/repos/${slug}/issues/${number}/assignees`, { assignees: add });
  if (remove.length > 0) await restSend("DELETE", `/repos/${slug}/issues/${number}/assignees`, { assignees: remove });
}

/** The title or the description of an issue were changed on GitHub since the page read them. */
export class EditConflict extends Error {}

/**
 * Change the title or the description of an issue. GitHub keeps no version to check against, so
 * the issue is read again first and the edit refused when the field no longer holds `was`, the
 * text the page showed; otherwise the edit would silently overwrite someone else's.
 */
export async function editIssue(
  slug: string,
  number: number,
  field: "title" | "body",
  value: string,
  was: string,
): Promise<void> {
  const current = await restGet(null, `/repos/${slug}/issues/${number}`);
  if (normalise(current[field]) !== normalise(was)) {
    throw new EditConflict(
      `The ${field === "title" ? "title" : "description"} was changed on GitHub since you opened it`,
    );
  }
  await restSend("PATCH", `/repos/${slug}/issues/${number}`, { [field]: value });
}

/** Text as compared for a conflict: GitHub stores an empty description as null and may keep \r\n. */
function normalise(text: unknown): string {
  return typeof text === "string" ? text.replaceAll("\r\n", "\n") : "";
}

const LINKED_BRANCHES_QUERY = `
query LinkedBranches($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    id
    issue(number: $number) { id linkedBranches(first: 100) { nodes { ref { name } } } }
  }
}`;

const LINK_BRANCH_MUTATION = `
mutation($issueId: ID!, $repositoryId: ID!, $oid: GitObjectID!, $name: String!) {
  createLinkedBranch(input: { issueId: $issueId, repositoryId: $repositoryId, oid: $oid, name: $name }) {
    linkedBranch { id }
  }
}`;

/**
 * Link `branch` to an issue under its Development section, so a pull request from it closes the
 * issue. GitHub creates the branch on the repo at `sha` as it links it (ADR 0017).
 */
export async function linkBranch(slug: string, number: number, branch: string, sha: string): Promise<void> {
  const [owner, name] = slug.split("/");
  const found = (await graphql(LINKED_BRANCHES_QUERY, { owner, name, number })).data.repository;
  if (!found?.issue) throw new Error(`No issue #${number} in ${slug}`);
  const payload = await graphql(LINK_BRANCH_MUTATION, {
    issueId: found.issue.id,
    repositoryId: found.id,
    oid: sha,
    name: branch,
  });
  // a refused mutation can still answer with data, holding null
  if (payload.errors?.length || !payload.data.createLinkedBranch?.linkedBranch) {
    throw new Error(payload.errors?.[0]?.message ?? "GitHub did not link the branch");
  }
}

/**
 * The issue a branch was started for, when its name begins with an issue number (`12-...`, as
 * redpaw and GitHub name them) and that issue lists the branch as linked; otherwise null.
 */
export async function linkedIssueOf(slug: string, branch: string): Promise<number | null> {
  const number = Number(/^(\d+)-/.exec(branch)?.[1]);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  const [owner, name] = slug.split("/");
  const payload = await graphql(LINKED_BRANCHES_QUERY, { owner, name, number });
  const names: string[] = (payload.data.repository?.issue?.linkedBranches?.nodes ?? []).map(
    (node: Json) => node.ref?.name,
  );
  return names.includes(branch) ? number : null;
}

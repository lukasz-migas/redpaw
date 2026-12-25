/**
 * Dependency updates (ADR 0022): the open pull requests of Renovate and Dependabot in the board's
 * repos, and the checks run again just before one is merged or set to auto-merge in a batch. A
 * batch picked from the pull request list (ADR 0033) goes through the same checks.
 */

import { groupUpdates } from "../shared/depUpdates.ts";
import {
  type CheckState,
  DEP_BOTS,
  type DepBot,
  type DepPull,
  type DepTarget,
  type DepUpdates,
  type MergeMethod,
  type MergePreview,
} from "../shared/types.ts";
import { checkState, graphql, type Json, mergeableOf, oneSearchAtATime, restGet } from "./github.ts";
import { AUTO_MERGE_MUTATION, mergeMethodsOf, mergePull, reviewPull } from "./pulls.ts";

/**
 * Owners named in one search. A search names owners (`user:`), not repos: a `repo:` term per repo
 * made long, heavy searches that met GitHub's secondary limits (ADR 0006).
 */
const OWNERS_PER_SEARCH = 20;

/** Pull requests read per search: one page, as large as GitHub allows. */
const PULLS_PER_SEARCH = 100;

/** How each bot is named in a search: its GitHub App. */
const BOT_AUTHOR: Record<DepBot, string> = { renovate: "app/renovate", dependabot: "app/dependabot" };

const SEARCH_QUERY = `
query DepUpdates($q: String!) {
  search(type: ISSUE, query: $q, first: ${PULLS_PER_SEARCH}) {
    issueCount
    nodes {
      ... on PullRequest {
        number title url isDraft updatedAt headRefOid mergeable
        autoMergeRequest { enabledAt }
        repository {
          nameWithOwner mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed autoMergeAllowed
          viewerDefaultMergeMethod
        }
        commits(last: 1) {
          nodes {
            commit {
              statusCheckRollup {
                state
                contexts(first: 50) {
                  nodes {
                    __typename
                    ... on CheckRun { conclusion detailsUrl }
                    ... on StatusContext { state targetUrl }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

/** Check run conclusions that make a rollup fail. */
const FAILED = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE", "ACTION_REQUIRED"]);

/** The address of the first failing check of a rollup, or null. */
function failedCheckUrl(rollup: Json): string | null {
  for (const node of rollup?.contexts?.nodes ?? []) {
    if (node?.__typename === "CheckRun" && FAILED.has(node.conclusion)) return node.detailsUrl ?? null;
    if (node?.__typename === "StatusContext" && (node.state === "FAILURE" || node.state === "ERROR")) {
      return node.targetUrl ?? null;
    }
  }
  return null;
}

/**
 * One pull request from the search answer as the tab lists it. `hasChecks` says whether its repo
 * runs checks; there, a head with no checks yet is waiting for them (EXPECTED), not green, since
 * GitHub has no rollup in the moments after a bot pushes.
 */
export function mapDepPull(node: Json, bot: DepBot, hasChecks: boolean): DepPull {
  const rollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup ?? null;
  const mergeable = node.mergeable === "MERGEABLE" || node.mergeable === "CONFLICTING" ? node.mergeable : "UNKNOWN";
  return {
    slug: node.repository.nameWithOwner,
    number: node.number,
    title: node.title,
    url: node.url,
    bot,
    headSha: node.headRefOid,
    isDraft: Boolean(node.isDraft),
    mergeable,
    checks: rollup || !hasChecks ? checkState(rollup?.state) : "EXPECTED",
    failedCheckUrl: failedCheckUrl(rollup),
    mergeMethod: mergeMethodsOf(node.repository)[0] ?? null,
    autoMergeAllowed: node.repository.autoMergeAllowed === true,
    autoMerge: Boolean(node.autoMergeRequest),
    updatedAt: node.updatedAt,
  };
}

/**
 * The open pull requests of Renovate and Dependabot in the repos `slugs`, grouped by the update
 * they make. One search per bot per OWNERS_PER_SEARCH owners of those repos, queued with the other
 * searches; pull requests of the owners' other repos are dropped after reading. Each search reads
 * the newest PULLS_PER_SEARCH and counts the rest, in any repo of those owners, in `leftOut`. A
 * search GitHub refuses or does not finish fails the whole read, so nothing seems merged.
 * `hasChecks` says whether a repo runs checks (see mapDepPull).
 */
export async function fetchDepUpdates(slugs: string[], hasChecks: (slug: string) => boolean): Promise<DepUpdates> {
  const asked = new Set(slugs.map((slug) => slug.toLowerCase()));
  const owners = [...new Set(slugs.map((slug) => (slug.split("/")[0] as string).toLowerCase()))].sort();
  const pulls: DepPull[] = [];
  let leftOut = 0;
  for (let i = 0; i < owners.length; i += OWNERS_PER_SEARCH) {
    const scope = owners
      .slice(i, i + OWNERS_PER_SEARCH)
      .map((owner) => `user:${owner}`)
      .join(" ");
    for (const bot of DEP_BOTS) {
      const q = `is:pr is:open archived:false author:${BOT_AUTHOR[bot]} ${scope}`;
      const payload = await oneSearchAtATime(() => graphql(SEARCH_QUERY, { q }));
      const search = payload.data.search;
      // errors can come with data holding a null search, or a partial one
      if (payload.errors?.length || !search) {
        throw new Error(payload.errors?.[0]?.message ?? "GitHub did not answer the search");
      }
      const nodes = ((search.nodes ?? []) as Json[]).filter((node) => node?.repository?.nameWithOwner);
      leftOut += Math.max(0, (search.issueCount ?? 0) - nodes.length);
      for (const node of nodes) {
        const slug = String(node.repository.nameWithOwner);
        if (asked.has(slug.toLowerCase())) pulls.push(mapDepPull(node, bot, hasChecks(slug)));
      }
    }
  }
  return { groups: groupUpdates(pulls), leftOut };
}

const PULL_NOW_QUERY = `
query DepPullNow($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed autoMergeAllowed viewerDefaultMergeMethod
    defaultBranchRef { target { ... on Commit { statusCheckRollup { state } } } }
    pullRequest(number: $number) {
      id state isDraft headRefOid headRefName baseRefName isCrossRepository reviewDecision
      author { __typename login }
      viewerLatestReview { state }
      autoMergeRequest { enabledAt }
      commits(last: 1) { nodes { commit { committedDate statusCheckRollup { state } } } }
    }
  }
}`;

/**
 * How old a head with no checks must be before it counts as having none, in a repo whose default
 * branch has none either. GitHub has no rollup in the moments after a push, and a repo whose
 * workflows run only on pull requests gives no other hint that checks are coming. The bots write a
 * new commit on each push, so its commit date is close to when it was pushed. The tradeoff: a fresh
 * head in a repo with no CI is refused for this long; checks that take longer to register are missed.
 */
export const NO_CHECKS_AFTER_MS = 2 * 60_000;

/** What a batch acts on, as GitHub has it now. */
interface PullNow {
  id: string;
  method: MergeMethod;
  checks: CheckState;
  approved: boolean;
  autoMergeAllowed: boolean;
  autoMerge: boolean;
  /** Opened by Renovate or Dependabot, so a batch may approve it. */
  bot: boolean;
  changesRequested: boolean;
  baseRef: string;
  /** Its branch when that is in the repo itself; null for one from a fork. */
  ownHeadRef: string | null;
}

/** Whether a pull request's GraphQL `author` is Renovate or Dependabot; a person's account of that name is not. */
function isBotAuthor(author: Json): boolean {
  const login = String(author?.login ?? "").replace(/\[bot\]$/, "");
  return author?.__typename === "Bot" && DEP_BOTS.some((bot) => bot === login);
}

/**
 * Read a pull request again just before acting on it, and refuse, with why, one that is no longer
 * open, moved from the head the user was shown, is a draft, or is in a repo that allows no merge
 * method; with `botsOnly`, also one that is not a bot's. A head with no checks is waiting for its
 * checks (EXPECTED), not green, in a repo whose default branch has some, or while it is younger than
 * NO_CHECKS_AFTER_MS.
 */
async function pullNow(target: DepTarget, botsOnly = true): Promise<PullNow> {
  const now = Date.now();
  const [owner, name] = target.slug.split("/");
  const repository = (await graphql(PULL_NOW_QUERY, { owner, name, number: target.number })).data.repository;
  const pull = repository?.pullRequest;
  if (!pull) throw new Error("Pull request not found");
  if (pull.state !== "OPEN") throw new Error(`It is already ${String(pull.state).toLowerCase()}`);
  const bot = isBotAuthor(pull.author);
  if (botsOnly && !bot) throw new Error("It is not a Renovate or Dependabot pull request");
  if (pull.headRefOid !== target.headSha) throw new Error("It has new commits since the list was read; look again");
  if (pull.isDraft) throw new Error("It is a draft");
  const method = mergeMethodsOf(repository)[0];
  if (!method) throw new Error("The repository allows no merge method");
  const commit = pull.commits?.nodes?.[0]?.commit;
  const rollup = commit?.statusCheckRollup ?? null;
  const hasChecks = Boolean(repository.defaultBranchRef?.target?.statusCheckRollup);
  // an unreadable date counts as fresh, so it waits rather than merges
  const settled = now - (Date.parse(String(commit?.committedDate ?? "")) || now) >= NO_CHECKS_AFTER_MS;
  return {
    id: pull.id,
    method,
    checks: rollup || (!hasChecks && settled) ? checkState(rollup?.state) : "EXPECTED",
    approved: pull.viewerLatestReview?.state === "APPROVED",
    autoMergeAllowed: repository.autoMergeAllowed === true,
    autoMerge: Boolean(pull.autoMergeRequest),
    bot,
    changesRequested: pull.reviewDecision === "CHANGES_REQUESTED",
    baseRef: String(pull.baseRefName ?? ""),
    ownHeadRef: pull.isCrossRepository === false && pull.headRefName ? String(pull.headRefName) : null,
  };
}

/** Why GitHub would not merge a pull request in a `mergeable_state`, or null when it would. */
function mergeRefusal(state: string): string | null {
  switch (state) {
    case "clean":
    case "has_hooks":
      return null;
    case "blocked":
      return "Branch protection blocks the merge (a required review or check is missing), so it was left open";
    case "behind":
      return "It is behind its base branch, which must be up to date to merge";
    case "dirty":
      return "It has merge conflicts";
    case "unstable":
      return "Some of its checks are not green";
    case "draft":
      return "It is a draft";
    case "unknown":
      return "GitHub has not worked out yet whether it can be merged; try again in a moment";
    default:
      return `GitHub reports it as ${state || "not mergeable"}`;
  }
}

/**
 * Times `mergeable_state` is read while GitHub is still working it out, and the wait between. Each
 * merge into a base makes GitHub work it out again for the others, so a batch in one repo needs it.
 */
const STATE_READS = 5;
const STATE_WAIT_MS = 2000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The `mergeable_state` of a pull request at the head the user was shown, read again while
 * `settling` says GitHub may still be working it out, at most STATE_READS times.
 */
async function mergeState(
  target: DepTarget,
  settling: (state: string) => boolean,
  wait: (ms: number) => Promise<void>,
): Promise<string> {
  for (let read = 1; ; read += 1) {
    // revalidated by ETag, so a state changed by an approval is read, not one kept from before
    const pull = await restGet(null, `/repos/${target.slug}/pulls/${target.number}`);
    if (pull.head?.sha !== target.headSha) throw new Error("It has new commits since the list was read; look again");
    const state = String(pull.mergeable_state ?? "unknown");
    if (!settling(state) || read === STATE_READS) return state;
    await wait(STATE_WAIT_MS);
  }
}

/**
 * Approve (unless the viewer already did) and merge a bot pull request with its repo's merge
 * method, at the head the user was shown. Only green pull requests, and only when GitHub reports
 * it mergeable without bypassing branch protection: an admin's merge through the API would skip
 * protection GitHub reports as `blocked`. It is approved only once GitHub says the merge can go
 * ahead, or that protection blocks it (which an approval may lift), so a pull request with
 * conflicts or behind its base is not approved. Returns what was done, for the result line.
 */
export async function mergeDepPull(target: DepTarget, wait: (ms: number) => Promise<void> = sleep): Promise<string> {
  return mergeRead(target, await pullNow(target), wait);
}

/**
 * Merge a pull request picked from the pull request list (ADR 0033), a bot's or a person's, with the
 * checks of mergeDepPull. Only a bot's is approved: a person's waits for a review where protection
 * wants one, and is refused while a review asks for changes. `mergedHeads` holds the branches this
 * batch merged so far, as `slug:branch`. A pull request still going into one of those is refused, as
 * its commits would land on a branch that is done and never reach the base the user expects.
 */
export async function mergePickedPull(
  target: DepTarget,
  mergedHeads: Set<string> = new Set(),
  wait: (ms: number) => Promise<void> = sleep,
): Promise<string> {
  const now = await pullNow(target, false);
  if (!now.bot && now.changesRequested) throw new Error("A review asks for changes");
  const branch = (name: string) => `${target.slug.toLowerCase()}:${name}`;
  if (mergedHeads.has(branch(now.baseRef))) {
    throw new Error(`Its base branch ${now.baseRef} was just merged; change its base first`);
  }
  const done = await mergeRead(target, now, wait);
  if (now.ownHeadRef) mergedHeads.add(branch(now.ownHeadRef));
  return done;
}

/** The checks and writes of a batch merge on a pull request just read; only a bot's is ever approved. */
async function mergeRead(target: DepTarget, now: PullNow, wait: (ms: number) => Promise<void>): Promise<string> {
  const approve = now.bot && !now.approved;
  if (now.checks === "EXPECTED") throw new Error("Its checks have not registered yet; try again in a few minutes");
  if (now.checks !== "SUCCESS" && now.checks !== null) {
    throw new Error(`Its checks are not green (${now.checks.toLowerCase()})`);
  }
  let state = await mergeState(target, (read) => read === "unknown", wait);
  const lifts = state === "blocked" && approve;
  if (mergeRefusal(state) && !lifts) throw new Error(mergeRefusal(state) as string);
  if (approve) await reviewPull(target.slug, target.number, "APPROVE", "");
  // the approval just sent may not count yet
  if (lifts) state = await mergeState(target, (read) => read === "unknown" || read === "blocked", wait);
  const refusal = mergeRefusal(state);
  if (refusal) throw new Error(refusal);
  await mergePull(target.slug, target.number, now.method, target.headSha);
  return `${approve ? "Approved and merged" : "Merged"} #${target.number} (${now.method})`;
}

/**
 * Approve (unless the viewer already did) and turn on auto-merge for a bot pull request whose
 * checks have not failed, with its repo's merge method. GitHub then merges it once branch
 * protection allows, so nothing is bypassed. One GitHub would refuse (it can be merged now, or has
 * conflicts) is refused before it is approved. Returns what was done, for the result line.
 */
export async function autoMergeDepPull(
  target: DepTarget,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<string> {
  const now = await pullNow(target);
  if (now.autoMerge) return `Auto-merge was already on for #${target.number}`;
  if (!now.autoMergeAllowed) throw new Error("The repository does not allow auto-merge");
  if (now.checks === "FAILURE" || now.checks === "ERROR") throw new Error("Its checks failed");
  const state = await mergeState(target, (read) => read === "unknown", wait);
  if (state === "clean" || state === "has_hooks") throw new Error("It can be merged now; merge it instead");
  if (state === "dirty") throw new Error("It has merge conflicts");
  if (!now.approved) await reviewPull(target.slug, target.number, "APPROVE", "");
  const payload = await graphql(AUTO_MERGE_MUTATION, {
    id: now.id,
    method: now.method.toUpperCase(),
    head: target.headSha,
  });
  // a refused mutation can still answer with data, holding null
  if (payload.errors?.length || !payload.data.enablePullRequestAutoMerge?.pullRequest) {
    throw new Error(payload.errors?.[0]?.message ?? "GitHub did not turn on auto-merge");
  }
  return now.approved
    ? `Turned on auto-merge for #${target.number} (${now.method})`
    : `Approved #${target.number} and turned on auto-merge (${now.method})`;
}

/** Pull requests read in one query of fetchMergePreviews. */
const PREVIEWS_PER_QUERY = 20;

/**
 * How pull requests stand now, for the confirmation of a batch merge: a list kept open for a while
 * holds old heads and checks. In the order asked for, 20 per query; one GitHub could not read is
 * left out, and a query it refuses as a whole fails the read.
 */
export async function fetchMergePreviews(pulls: { slug: string; number: number }[]): Promise<MergePreview[]> {
  const previews: MergePreview[] = [];
  for (let start = 0; start < pulls.length; start += PREVIEWS_PER_QUERY) {
    const chunk = pulls.slice(start, start + PREVIEWS_PER_QUERY);
    const variables: Record<string, unknown> = {};
    const parameters: string[] = [];
    const fields = chunk.map(({ slug, number }, index) => {
      const [owner, name] = slug.split("/");
      Object.assign(variables, { [`o${index}`]: owner, [`n${index}`]: name, [`k${index}`]: number });
      parameters.push(`$o${index}: String!, $n${index}: String!, $k${index}: Int!`);
      return `p${index}: repository(owner: $o${index}, name: $n${index}) {
        mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed viewerDefaultMergeMethod
        defaultBranchRef { target { ... on Commit { statusCheckRollup { state } } } }
        pullRequest(number: $k${index}) {
          title state isDraft mergeable headRefOid baseRefName reviewDecision
          author { __typename login }
          commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
        }
      }`;
    });
    const payload = await graphql(`query MergePreviews(${parameters.join(", ")}) { ${fields.join(" ")} }`, variables);
    chunk.forEach(({ slug, number }, index) => {
      const repository = payload.data[`p${index}`];
      const pull = repository?.pullRequest;
      if (!pull) return;
      const rollup = pull.commits?.nodes?.[0]?.commit?.statusCheckRollup ?? null;
      const hasChecks = Boolean(repository.defaultBranchRef?.target?.statusCheckRollup);
      previews.push({
        slug,
        number,
        title: String(pull.title ?? ""),
        open: pull.state === "OPEN",
        isDraft: Boolean(pull.isDraft),
        mergeable: mergeableOf(pull.mergeable),
        checks: rollup || !hasChecks ? checkState(rollup?.state) : "EXPECTED",
        changesRequested: pull.reviewDecision === "CHANGES_REQUESTED",
        headSha: String(pull.headRefOid ?? ""),
        baseRef: String(pull.baseRefName ?? ""),
        mergeMethod: mergeMethodsOf(repository)[0] ?? null,
        bot: isBotAuthor(pull.author),
      });
    });
  }
  return previews;
}

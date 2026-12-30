/** Making GitHub stacks from open pull requests that go into each other's branches, and taking them apart (ADR 0036). */

import type { StackPlan } from "../shared/types.ts";
import { graphql, type Json, restSend } from "./github.ts";
import { Refusal } from "./history.ts";
import { mapStack, PullChanged, STACK_FIELD } from "./pulls.ts";

/** The version of GitHub's REST API that documents making stacks. */
const STACKS_API = { "X-GitHub-Api-Version": "2026-03-10" };

/** The repository part of a GraphQL answer, or its error. */
async function repositoryOf(query: string, slug: string, variables: Record<string, unknown>): Promise<Json> {
  const [owner, name] = slug.split("/");
  const payload = await graphql(query, { owner, name, ...variables });
  if (!payload.data?.repository) throw new Error(payload.errors?.[0]?.message ?? `${slug} could not be read`);
  return payload.data.repository;
}

/** The open pull requests from a branch of the repo; none for the default branch, which is not work to stack on. */
async function openPullsFrom(slug: string, branch: string): Promise<Json[]> {
  const repository = await repositoryOf(
    `query StackBelow($owner: String!, $name: String!, $ref: String!) {
      repository(owner: $owner, name: $name) {
        defaultBranchRef { name }
        ref(qualifiedName: $ref) {
          associatedPullRequests(states: OPEN, first: 5) {
            nodes { number title state isDraft baseRefName ${STACK_FIELD} }
          }
        }
      }
    }`,
    slug,
    { ref: `refs/heads/${branch}` },
  );
  if (repository.defaultBranchRef?.name === branch) return [];
  return repository.ref?.associatedPullRequests?.nodes ?? [];
}

/**
 * What stacking a pull request from the branch `head` into `base` would do: the pull requests below
 * it, followed from branch to branch down to a stack that is there already or to a branch no open
 * pull request comes from. Null when `base` is itself such a branch, so there is nothing to stack on.
 */
export async function stackUnder(slug: string, head: string, base: string): Promise<StackPlan | null> {
  const seen = new Set([head]);
  const plan: StackPlan = { under: [], base, joins: null, added: [], blocked: null };
  for (;;) {
    if (seen.has(plan.base)) {
      return { ...plan, blocked: "These pull requests go into each other's branches in a circle" };
    }
    seen.add(plan.base);
    const pulls = await openPullsFrom(slug, plan.base);
    const [pull] = pulls;
    if (!pull) return plan.under.length > 0 ? plan : null;
    if (pulls.length > 1) {
      const numbers = pulls.map(({ number }) => `#${number}`).join(", ");
      return { ...plan, blocked: `More than one open pull request comes from ${plan.base}: ${numbers}` };
    }
    const stack = mapStack(pull);
    if (stack) {
      const top = stack.pulls.at(-1)?.number;
      return {
        ...plan,
        under: [...stack.pulls, ...plan.under],
        base: stack.base,
        joins: stack.number,
        blocked:
          top === pull.number
            ? null
            : `#${pull.number} is not at the top of its stack, #${top} is, and GitHub adds only on top`,
      };
    }
    const { number, title, state, isDraft } = pull;
    plan.under = [{ number, title, state, isDraft }, ...plan.under];
    plan.added = [number, ...plan.added];
    plan.base = pull.baseRefName;
  }
}

/** What stacking an open pull request would do, read fresh. Refuses one that can be in no new stack. */
export async function planStack(slug: string, number: number): Promise<StackPlan> {
  const repository = await repositoryOf(
    `query StackPlan($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) { state isCrossRepository headRefName baseRefName stack { number } }
      }
    }`,
    slug,
    { number },
  );
  const pull = repository.pullRequest;
  if (!pull) throw new Error(`No pull request #${number} in ${slug}`);
  if (pull.state !== "OPEN") throw new Refusal("Only an open pull request can be stacked");
  if (pull.isCrossRepository) throw new Refusal("It comes from a fork, which GitHub does not stack");
  if (pull.stack) throw new Refusal("It is in a stack already");
  const plan = await stackUnder(slug, pull.headRefName, pull.baseRefName);
  if (!plan) throw new Refusal(`No open pull request comes from ${pull.baseRefName}, so there is none to stack it on`);
  return plan;
}

/** Make or extend the stack of `plan` with pull request `number`, if it is still on those the user saw, `under`. */
async function sendStack(slug: string, number: number, plan: StackPlan | null, under: number[]): Promise<void> {
  if (plan?.blocked) throw new Refusal(plan.blocked);
  if (!plan || plan.under.map((pull) => pull.number).join() !== under.join()) {
    throw new PullChanged("The pull requests below it changed. Look at them again before stacking it.");
  }
  const path = `/repos/${slug}/stacks${plan.joins === null ? "" : `/${plan.joins}/add`}`;
  await restSend("POST", path, { pull_requests: [...plan.added, number] }, STACKS_API);
}

/** Stack an open pull request on `under`, the ones the page showed below it, bottom first. */
export async function stackPull(slug: string, number: number, under: number[]): Promise<void> {
  await sendStack(slug, number, await planStack(slug, number), under);
}

/** The same for one just created from `head` into `base`, which GitHub may not list yet. */
export async function stackNewPull(
  slug: string,
  number: number,
  head: string,
  base: string,
  under: number[],
): Promise<void> {
  await sendStack(slug, number, await stackUnder(slug, head, base), under);
}

/**
 * Take the stack of a pull request apart: every one not merged leaves it and keeps its base branch.
 * `leaving` are those the page showed, bottom first. Returns a note when GitHub kept one of them.
 */
export async function unstackPulls(slug: string, number: number, leaving: number[]): Promise<string | undefined> {
  const repository = await repositoryOf(
    `query Unstack($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) { pullRequest(number: $number) { ${STACK_FIELD} } }
    }`,
    slug,
    { number },
  );
  const stack = mapStack(repository.pullRequest ?? {});
  const now = stack?.pulls.filter((pull) => pull.state !== "MERGED").map((pull) => pull.number);
  if (!stack || now?.join() !== leaving.join()) {
    throw new PullChanged("The stack changed. Look at it again before taking it apart.");
  }
  // answers nothing when the whole stack is gone, or else what is left of it
  const left = await restSend("POST", `/repos/${slug}/stacks/${stack.number}/unstack`, undefined, STACKS_API);
  const kept = ((left?.pull_requests ?? []) as Json[])
    .filter((pull) => leaving.includes(pull.number) && !pull.merged_at)
    .map((pull) => `#${pull.number}`);
  return kept.length > 0
    ? `GitHub kept ${kept.join(", ")} in the stack, as it does with one queued to merge`
    : undefined;
}

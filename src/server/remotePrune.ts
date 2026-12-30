/** Find and delete GitHub branches whose current tip was merged into the default branch. */

import type { RemotePruneCandidate, RemotePruneRequest } from "../shared/types.ts";
import type { Cache } from "./config.ts";
import { graphql, type Json, listBranches } from "./github.ts";
import { branchInUse, deleteBranchAtTip } from "./pulls.ts";

/** Keep the number of nested pull request connections per GitHub query small. */
const BRANCHES_PER_QUERY = 20;

type BranchCheck = RemotePruneCandidate | string;

function checkBranch(repo: Json, branch: string, index: number): BranchCheck {
  if (branch === repo.defaultBranchRef.name) return "It is the default branch";
  const ref = repo[`ref${index}`];
  if (!ref || ref.name !== branch || ref.prefix !== "refs/heads/") return "The branch is gone";
  if (ref.refUpdateRule?.pattern || ref.refUpdateRule?.allowsDeletions === false) return "The branch is protected";
  const sha = ref.target?.oid;
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) return "GitHub did not report the branch tip";
  const onto = repo[`base${index}`]?.totalCount;
  const from = ref.openHeads?.totalCount;
  if (typeof onto !== "number" || typeof from !== "number") return "GitHub did not report its open pull requests";
  const inUse = branchInUse({ onto, from });
  if (inUse) return `The branch is still in use: ${inUse}`;
  const merged = (ref.mergedHeads?.nodes ?? []).find(
    (pull: Json) =>
      pull?.state === "MERGED" &&
      pull.isCrossRepository === false &&
      pull.repository?.id === repo.id &&
      pull.baseRefName === repo.defaultBranchRef.name &&
      pull.headRefName === branch &&
      pull.headRefOid === sha,
  );
  if (!merged) return "The current tip was not merged into the default branch through a pull request";
  if (merged.viewerCanDeleteHeadRef !== true) return "GitHub does not let you delete the branch";
  return { branch, sha, base: merged.baseRefName, pull: merged.number };
}

/** Use the same live eligibility checks in the preview and just before a delete. */
async function inspectBranches(slug: string, branches: string[]): Promise<{ repo: string; checks: BranchCheck[] }> {
  const [owner, name] = slug.split("/");
  const variables: Record<string, unknown> = { owner, name };
  const parameters: string[] = [];
  const fields = branches.map((branch, index) => {
    variables[`branch${index}`] = branch;
    variables[`ref${index}`] = `refs/heads/${branch}`;
    parameters.push(`$branch${index}: String!`, `$ref${index}: String!`);
    return `
      base${index}: pullRequests(states: OPEN, baseRefName: $branch${index}, first: 1) { totalCount }
      ref${index}: ref(qualifiedName: $ref${index}) {
        name prefix target { oid }
        refUpdateRule { pattern allowsDeletions }
        openHeads: associatedPullRequests(states: OPEN, first: 1) { totalCount }
        mergedHeads: associatedPullRequests(states: MERGED, last: 20) {
          nodes { number state isCrossRepository repository { id } baseRefName headRefName headRefOid viewerCanDeleteHeadRef }
        }
      }`;
  });
  const payload = await graphql(
    `query RemotePruneBranches($owner: String!, $name: String!, ${parameters.join(", ")}) {
      repository(owner: $owner, name: $name) {
        id isArchived viewerPermission defaultBranchRef { name }
        ${fields.join("\n")}
      }
    }`,
    variables,
  );
  const repo = payload.data?.repository;
  if (payload.errors?.length || !repo?.id || !repo.defaultBranchRef?.name) {
    throw new Error(payload.errors?.[0]?.message ?? "GitHub did not report the repository's default branch");
  }
  if (repo.isArchived) throw new Error("The repository is archived");
  if (!["WRITE", "MAINTAIN", "ADMIN"].includes(repo.viewerPermission)) {
    throw new Error("GitHub write access is required to prune branches");
  }
  return { repo: repo.id, checks: branches.map((branch, index) => checkBranch(repo, branch, index)) };
}

/** Preview still-present GitHub branches with a same-repository merge for their exact tip. */
export async function remotePruneCandidates(cache: Cache, slug: string): Promise<RemotePruneCandidate[]> {
  const branches = [...new Set(await listBranches(cache, slug))];
  const candidates: RemotePruneCandidate[] = [];
  for (let start = 0; start < branches.length; start += BRANCHES_PER_QUERY) {
    const { checks } = await inspectBranches(slug, branches.slice(start, start + BRANCHES_PER_QUERY));
    for (const check of checks) if (typeof check !== "string") candidates.push(check);
  }
  return candidates.sort((a, b) => a.branch.localeCompare(b.branch));
}

/** Recheck the selected branch and delete it only at the tip the user reviewed. */
export async function pruneRemoteBranch(slug: string, { branch, sha }: RemotePruneRequest): Promise<void> {
  const {
    repo,
    checks: [check],
  } = await inspectBranches(slug, [branch]);
  if (!check || typeof check === "string") throw new Error(check ?? "GitHub did not report the branch");
  if (check.sha !== sha) throw new Error("The branch moved since the preview");
  await deleteBranchAtTip(repo, branch, sha);
}

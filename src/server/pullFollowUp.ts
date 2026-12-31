/** Prove the source and pin the target of a change prepared from a merged pull request. */

import { createHash, randomUUID } from "node:crypto";
import { worktreeDir } from "../shared/board.ts";
import type { FollowUpCommit, FollowUpPlan, FollowUpRequest, FollowUpResult } from "../shared/pullFollowUp.ts";
import { changedFiles } from "./commits.ts";
import { git, NO_PROMPT_ENV, parseSlug } from "./git.ts";
import { checkBranchName, createWorktree, listChanges } from "./gitActions.ts";
import { graphql } from "./github.ts";
import { Refusal } from "./history.ts";

const FULL_SHA = /^[0-9a-f]{40}$/;
const GIT_OPTIONS = { env: { ...NO_PROMPT_ENV, GIT_NO_REPLACE_OBJECTS: "1" } };
const WRITE_OPTIONS = { ...GIT_OPTIONS, timeout: 120_000, group: true };

const MERGED_PULL = `
query MergedPullSource($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state baseRefName headRefOid
      mergeCommit { oid }
      commits(first: 100, after: $after) {
        totalCount
        nodes { commit { oid messageHeadline } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

export interface MergedPullSource {
  slug: string;
  number: number;
  base: string;
  headSha: string;
  landingSha: string | null;
  commits: FollowUpCommit[];
}

/** Read a fresh, complete commit list and check that its PR identity holds across pages. */
export async function readMergedPullSource(slug: string, number: number): Promise<MergedPullSource> {
  const [owner, name] = slug.split("/");
  const commits: FollowUpCommit[] = [];
  let source: MergedPullSource | undefined;
  let count = 0;
  let after: string | null = null;
  do {
    const result = await graphql(MERGED_PULL, { owner, name, number, after });
    const pull = result.data?.repository?.pullRequest;
    if (pull?.state !== "MERGED") throw new Refusal("This pull request is no longer reported as merged.");
    const { baseRefName: base, headRefOid: headSha } = pull;
    const landingSha = pull.mergeCommit?.oid ?? null;
    const page = pull.commits;
    if (
      typeof base !== "string" ||
      !isSha(headSha) ||
      (landingSha !== null && !isSha(landingSha)) ||
      !Array.isArray(page?.nodes) ||
      !Number.isSafeInteger(page?.totalCount) ||
      typeof page?.pageInfo?.hasNextPage !== "boolean"
    ) {
      throw new Refusal("GitHub did not return the merged pull request's source.");
    }
    if (!source) {
      source = { slug, number, base, headSha, landingSha, commits };
      count = page.totalCount;
    }
    if (
      base !== source.base ||
      headSha !== source.headSha ||
      landingSha !== source.landingSha ||
      count !== page.totalCount
    )
      throw new Refusal("The pull request changed while reading its commits. Try again.");
    for (const node of page.nodes) {
      const commit = node?.commit;
      if (!isSha(commit?.oid)) throw new Refusal("GitHub did not return every pull request commit.");
      commits.push({ sha: commit.oid, subject: commit.messageHeadline ?? "" });
    }
    const next = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    if (
      commits.length > count ||
      (page.pageInfo.hasNextPage && (!page.nodes.length || typeof next !== "string" || !next || next === after))
    ) {
      throw new Refusal("GitHub did not return the complete pull request commit list.");
    }
    after = next;
  } while (after);
  const ids = new Set(commits.map(({ sha }) => sha));
  if (ids.size !== count || commits.length !== count || !ids.has(source.headSha))
    throw new Refusal("GitHub did not return the complete pull request commit list.");
  return source;
}

/** A full commit ID as returned by GitHub. */
export function isSha(value: unknown): value is string {
  return typeof value === "string" && FULL_SHA.test(value);
}

async function parentsOf(clone: string, sha: string): Promise<string[]> {
  const output = await git(clone, ["show", "-s", "--format=%P", sha], GIT_OPTIONS);
  return output.trim().split(" ").filter(Boolean);
}

async function fetchFollowUpRefs(
  clone: string,
  source: MergedPullSource,
  target: string,
  trackTarget: boolean,
): Promise<string> {
  const origin = await git(clone, ["config", "--get", "remote.origin.url"]).catch(() => "");
  if (parseSlug(origin)?.toLowerCase() !== source.slug.toLowerCase())
    throw new Refusal("The selected clone's origin no longer matches the pull request's repository.");

  const prefix = `refs/redpaw/follow-up/${randomUUID()}`;
  const targetRef = `${prefix}/target`;
  const sourceRef = `${prefix}/source`;
  try {
    await git(
      clone,
      [
        "fetch",
        "--no-write-fetch-head",
        "--no-tags",
        "--no-prune",
        "--no-recurse-submodules",
        // Refresh the configured remote-tracking branch on confirmation for the PR composer.
        ...(trackTarget ? [] : ["--refmap="]),
        "origin",
        `refs/heads/${target}:${targetRef}`,
        `refs/pull/${source.number}/head:${sourceRef}`,
      ],
      WRITE_OPTIONS,
    );
    const [targetSha, fetchedHead] = (await git(clone, ["rev-parse", targetRef, sourceRef], GIT_OPTIONS))
      .trim()
      .split("\n");
    if (fetchedHead !== source.headSha)
      throw new Refusal("The pull request head on origin differs from GitHub's metadata. Reload and preview it again.");
    if (!isSha(targetSha)) throw new Refusal("The target branch did not resolve to a commit.");
    return targetSha;
  } finally {
    await Promise.all([targetRef, sourceRef].map((ref) => git(clone, ["update-ref", "-d", ref], GIT_OPTIONS)));
  }
}

const LANDING_UNPROVEN =
  "The full landed change could not be verified in the original base. Review the pull request on GitHub.";

async function revertRange(clone: string, source: MergedPullSource, targetSha: string) {
  const sha = source.landingSha;
  if (!sha) throw new Refusal(LANDING_UNPROVEN);
  try {
    const parents = await parentsOf(clone, sha);
    const [before, second] = parents;
    if (!before || parents.length > 2 || (second && second !== source.headSha)) throw new Refusal(LANDING_UNPROVEN);

    const firstParent = await git(clone, ["rev-list", "--first-parent", `${before}..${targetSha}`], GIT_OPTIONS);
    if (!firstParent.split("\n").includes(sha)) throw new Refusal(LANDING_UNPROVEN);
    if (second) return { before, sha, mainline: true };

    // GitHub also reports the last rebased commit as the merge SHA. Prove the original
    // PR range and compare every changed path's exact preimage and postimage to the landing.
    const [bases, out] = await Promise.all([
      git(clone, ["merge-base", "--all", before, source.headSha], GIT_OPTIONS),
      git(clone, ["rev-list", `${before}..${source.headSha}`], GIT_OPTIONS),
    ]);
    const base = bases.trim();
    const original = new Set(out.trim().split("\n").filter(Boolean));
    if (!isSha(base) || original.size !== source.commits.length || source.commits.some(({ sha }) => !original.has(sha)))
      throw new Refusal(LANDING_UNPROVEN);
    const args = [
      "-c",
      "core.quotePath=true",
      "diff-tree",
      "-r",
      "--no-commit-id",
      "--raw",
      "--no-abbrev",
      "--no-renames",
      "--ignore-submodules=none",
    ];
    const [originalDelta, landedDelta] = await Promise.all([
      git(clone, [...args, base, source.headSha], GIT_OPTIONS),
      git(clone, [...args, before, sha], GIT_OPTIONS),
    ]);
    if (!landedDelta || originalDelta !== landedDelta) throw new Refusal(LANDING_UNPROVEN);
    return { before, sha, mainline: false };
  } catch {
    throw new Refusal(LANDING_UNPROVEN);
  }
}

/** Validate the request, fetch both refs and compute the exact changes to preview or apply. */
async function followUp(clone: string, source: MergedPullSource, request: FollowUpRequest, trackTarget: boolean) {
  const { kind, headSha, target, branch, commits } = request;
  if (headSha !== source.headSha || (kind === "revert" && target !== source.base))
    throw new Refusal("The pull request's head or base changed. Reload the pull request and preview again.");
  await checkBranchName(clone, target);
  await checkBranchName(clone, branch);
  if (branch === target) throw new Refusal("Choose a new branch name for the follow-up.");
  // The commit diff viewer honors replacement objects, but follow-up Git operations use original objects.
  if ((await git(clone, ["replace", "--list"])).trim())
    throw new Refusal(
      "This clone has Git replacement refs. Choose a clone without replacements to preview and apply the original change.",
    );

  const chosen = new Set(commits);
  const selected = source.commits.filter(({ sha }) => chosen.has(sha));
  if (kind === "backport" && (!chosen.size || chosen.size !== commits.length || selected.length !== chosen.size))
    throw new Refusal("Select distinct commits from this merged pull request.");

  const targetSha = await fetchFollowUpRefs(clone, source, target, trackTarget);
  const ref = `refs/heads/${target}`;
  let mainline = false;
  let ranges: (FollowUpCommit & { before: string })[];
  if (kind === "revert") {
    const range = await revertRange(clone, source, targetSha);
    mainline = range.mainline;
    const subject = (await git(clone, ["show", "-s", "--format=%s", range.sha], GIT_OPTIONS)).trim();
    ranges = [{ sha: range.sha, before: range.before, subject }];
  } else {
    ranges = [];
    for (const commit of selected) {
      const parents = await parentsOf(clone, commit.sha);
      const [before] = parents;
      if (parents.length !== 1 || !before)
        throw new Refusal(`Commit ${commit.sha} needs a single parent to backport it.`);
      await git(clone, ["merge-base", "--is-ancestor", commit.sha, source.headSha], GIT_OPTIONS).catch(() => {
        throw new Refusal(`Commit ${commit.sha} could not be verified in the pull request's history.`);
      });
      ranges.push({ ...commit, before });
    }
  }
  const confirmation = createHash("sha256")
    .update(
      JSON.stringify([
        clone,
        source.slug,
        source.number,
        headSha,
        source.base,
        source.landingSha,
        kind,
        ref,
        targetSha,
        branch,
        mainline,
        ranges,
      ]),
    )
    .digest("hex");
  return { ref, targetSha, ranges, mainline, confirmation };
}

/** Preview the landed delta to reverse, or the selected commits in the order Git will apply them. */
export async function previewFollowUp(
  clone: string,
  source: MergedPullSource,
  request: FollowUpRequest,
): Promise<FollowUpPlan> {
  const { ref, targetSha, ranges, confirmation } = await followUp(clone, source, request, false);
  const changes: FollowUpPlan["changes"] = [];
  for (const range of ranges) {
    changes.push({ ...range, files: await changedFiles(clone, range.before, range.sha) });
  }
  return { ref, targetSha, changes, confirmation, path: worktreeDir(clone, request.branch) };
}

/** Recheck a preview, then apply it in a new worktree that remains available if Git stops. */
export async function prepareFollowUp(
  clone: string,
  source: MergedPullSource,
  request: FollowUpRequest,
  confirmation: string,
): Promise<FollowUpResult> {
  const { branch, kind } = request;
  const plan = await followUp(clone, source, request, true);
  if (plan.confirmation !== confirmation)
    throw new Refusal("The target or source changed since the preview. Preview the change again.");
  const newRef = `refs/heads/${branch}`;
  const pullRef = `refs/pull/${source.number}/head`;
  const advertised = await git(clone, ["ls-remote", "--refs", "origin", newRef, plan.ref, pullRef], WRITE_OPTIONS);
  const refs = new Map(
    advertised
      .trim()
      .split("\n")
      .map((line) => {
        const [sha, ref] = line.split("\t");
        return [ref, sha];
      }),
  );
  // The follow-up composer could update a pre-existing branch on origin.
  if (refs.has(newRef)) throw new Refusal(`Origin already has a branch named ${branch}. Choose another name.`);
  if (refs.get(plan.ref) !== plan.targetSha || refs.get(pullRef) !== source.headSha)
    throw new Refusal("The target or source changed while confirming the preview. Preview the change again.");
  const { path } = await createWorktree(clone, branch, { pinnedSha: plan.targetSha });
  const shas = plan.ranges.map(({ sha }) => sha);
  const args =
    kind === "revert"
      ? ["revert", "--no-edit", ...(plan.mainline ? ["--mainline", "1"] : []), ...shas]
      : ["cherry-pick", "-x", ...shas];

  let error: string | null = null;
  const files = new Set<string>();
  let conflicts: string[] = [];
  try {
    const [head, ref, changes] = await Promise.all([
      git(path, ["rev-parse", "HEAD"], GIT_OPTIONS),
      git(path, ["symbolic-ref", "HEAD"], GIT_OPTIONS),
      listChanges(path),
    ]);
    if (head.trim() !== plan.targetSha || ref.trim() !== newRef || changes.length > 0)
      throw new Error("The new worktree changed during checkout. Inspect it before applying the change.");
    await git(path, args, WRITE_OPTIONS);
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  }
  try {
    const [changes, committed] = await Promise.all([
      listChanges(path),
      git(path, ["diff", "--name-only", "--no-renames", "-z", plan.targetSha, "HEAD"], GIT_OPTIONS),
    ]);
    for (const file of committed.split("\0").filter(Boolean)) files.add(file);
    for (const { path, from } of changes) {
      files.add(path);
      if (from) files.add(from);
    }
    conflicts = changes.filter(({ kind }) => kind === "conflicted").map(({ path }) => path);
    if (!error && changes.length > 0) error = "The worktree has uncommitted changes to inspect.";
    if (!error && !files.size) error = "The operation produced no net change to propose in a pull request.";
  } catch (cause) {
    error ??= cause instanceof Error ? cause.message : String(cause);
  }
  return {
    path,
    status: conflicts.length ? "conflict" : error ? "stopped" : "ready",
    files: [...files].sort(),
    conflicts,
    error,
  };
}

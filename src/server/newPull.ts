/**
 * Opening a pull request from a worktree's branch (ADR 0013): what it would contain, the material
 * for an AI draft, and creating it. The head branch always comes from git, never from a request;
 * the branch is pushed first when it needs to be, with the usual push that never forces.
 */

import type { CreatedPull, NewPull, PullPlan } from "../shared/types.ts";
import { commitFileDiff, listRefs, mergeBase, rangeLog, rangeMessages } from "./commits.ts";
import { type Cache, isSlug } from "./config.ts";
import { git, parseSlug, parseStatus } from "./git.ts";
import { push, pushTo } from "./gitActions.ts";
import { type Json, listBranches, restGet, restSend } from "./github.ts";
import { Refusal } from "./history.ts";
import { linkedIssueOf } from "./issues.ts";
import { stackNewPull, stackUnder } from "./stacks.ts";
import { COMMIT_DIFF_BUDGET, type CommitFile, commitMaterial } from "./summaries.ts";

/** Where GitHub looks for a pull request template, in the order it looks. */
const TEMPLATE_PATHS = [
  ".github/pull_request_template.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
  "pull_request_template.md",
  "PULL_REQUEST_TEMPLATE.md",
  "docs/pull_request_template.md",
  "docs/PULL_REQUEST_TEMPLATE.md",
];
const TEMPLATE_FOLDER = ".github/PULL_REQUEST_TEMPLATE";
const MAX_TEMPLATE_BYTES = 64 * 1024;

/** A branch name from GitHub, or null when the answer holds none. */
const branchName = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

/**
 * The default branch of a repo on GitHub and, for a fork, its parent. The parent becomes a repo a
 * pull request may be opened in, so only an owner/name slug is taken as one.
 */
async function repoInfo(
  cache: Cache,
  slug: string,
): Promise<{ defaultBranch: string | null; parent: { slug: string; defaultBranch: string | null } | null }> {
  const body = await restGet(cache, `/repos/${slug}`);
  const parent = body?.parent;
  return {
    defaultBranch: branchName(body?.default_branch),
    parent: isSlug(parent?.full_name)
      ? { slug: parent.full_name, defaultBranch: branchName(parent.default_branch) }
      : null,
  };
}

/**
 * The open pull request GitHub lists for the branch, if any. Creating one is refused while it
 * exists, so an answer that is not a list cannot be taken as "none".
 */
function existingPull(open: unknown): { number: number; url: string } | null {
  if (!Array.isArray(open)) throw new Error("GitHub did not list the open pull requests of the branch");
  const first: Json = open[0];
  if (first === undefined) return null;
  if (!Number.isSafeInteger(first?.number) || first.number <= 0) {
    throw new Error("GitHub listed an open pull request of the branch without its number");
  }
  return { number: first.number, url: typeof first.html_url === "string" ? first.html_url : "" };
}

/** A text file of HEAD, or null when it is missing or too large. */
async function headText(cwd: string, file: string): Promise<string | null> {
  const size = await git(cwd, ["cat-file", "-s", `HEAD:${file}`]).catch(() => null);
  if (size === null || Number(size) > MAX_TEMPLATE_BYTES) return null;
  return git(cwd, ["cat-file", "blob", `HEAD:${file}`]).catch(() => null);
}

/** The repo's pull request template at the worktree's HEAD; the first one of a folder of templates. */
export async function pullTemplate(cwd: string): Promise<string | null> {
  for (const file of TEMPLATE_PATHS) {
    const text = await headText(cwd, file);
    if (text !== null) return text;
  }
  const names = await git(cwd, ["ls-tree", "--name-only", `HEAD:${TEMPLATE_FOLDER}`]).catch(() => "");
  const first = names
    .split("\n")
    .filter((name) => name.toLowerCase().endsWith(".md"))
    .sort()[0];
  return first ? headText(cwd, `${TEMPLATE_FOLDER}/${first}`) : null;
}

/** The checked out branch, the name it has (or will have) on origin, and whether it needs a push. */
async function branchState(cwd: string) {
  const status = parseStatus(await git(cwd, ["status", "--porcelain=v2", "--branch"]));
  if (!status.branch) throw new Error("HEAD is detached, so there is no branch to open a pull request from");
  const headSha = (await git(cwd, ["rev-parse", "--verify", "HEAD"]).catch(() => "")).trim();
  if (!headSha) throw new Error("The branch has no commits yet");
  let remoteBranch = status.branch;
  if (status.upstream) {
    if (!status.upstream.startsWith("origin/")) {
      throw new Error(`${status.branch} tracks ${status.upstream}; a pull request needs the branch on origin`);
    }
    remoteBranch = status.upstream.slice("origin/".length);
  }
  return {
    branch: status.branch,
    remoteBranch,
    headSha,
    needsPush: !status.upstream || status.ahead > 0,
    uncommitted: status.changed + status.untracked + status.conflicted,
  };
}

/**
 * The local copy of a branch of `target`: a remote-tracking branch of a remote pointing at it. Origin
 * is the clone's own repo `slug`, also when its address still has the name from before a rename.
 */
async function localBase(cwd: string, slug: string, target: string, base: string): Promise<string | null> {
  const [config, refs] = await Promise.all([
    git(cwd, ["config", "--get-regexp", "^remote\\..*\\.url$"]).catch(() => ""),
    listRefs(cwd),
  ]);
  const own = target.toLowerCase() === slug.toLowerCase();
  for (const line of config.split("\n")) {
    const match = /^remote\.(.+)\.url (.+)$/.exec(line);
    if (!match) continue;
    const named = parseSlug(match[2] ?? null)?.toLowerCase() === target.toLowerCase();
    if (!named && !(own && match[1] === "origin")) continue;
    const ref = `${match[1]}/${base}`;
    if (refs.remote.includes(ref)) return ref;
  }
  return own && refs.local.includes(base) ? base : null;
}

interface Prepared extends Omit<PullPlan, "stackPlan"> {
  defaultBranch: string | null;
  /** The head branch as GitHub names it in the target: `branch`, or `owner:branch` from a fork. */
  headRef: string;
  /** The base branch of the open pull request of the branch, when there is one. */
  existingBase: string | null;
}

async function prepare(
  cache: Cache,
  cwd: string,
  slug: string,
  wanted: { target?: string; base?: string },
): Promise<Prepared> {
  const info = await repoInfo(cache, slug);
  const targets = [slug, ...(info.parent ? [info.parent.slug] : [])];
  const target = wanted.target
    ? targets.find((candidate) => candidate.toLowerCase() === wanted.target?.toLowerCase())
    : slug;
  if (!target) throw new Error(`A pull request from ${slug} can go to ${targets.join(" or ")}`);
  const defaultBranch = target === slug ? info.defaultBranch : (info.parent?.defaultBranch ?? null);
  const branches = await listBranches(cache, target);
  const baseBranches = defaultBranch && !branches.includes(defaultBranch) ? [defaultBranch, ...branches] : branches;
  const base = wanted.base ?? defaultBranch ?? baseBranches[0];
  if (!base || !baseBranches.includes(base)) throw new Error(`No such branch in ${target}: ${base ?? ""}`);

  const state = await branchState(cwd);
  const owner = slug.split("/")[0] ?? "";
  const headRef = target === slug ? state.remoteBranch : `${owner}:${state.remoteBranch}`;
  const ref = await localBase(cwd, slug, target, base);
  const since = ref ? await mergeBase(cwd, ref, state.headSha) : null;
  const [log, behind, template, open, closes] = await Promise.all([
    since ? rangeLog(cwd, since, state.headSha) : { commits: [], more: false, files: [] },
    ref
      ? git(cwd, ["rev-list", "--count", "--end-of-options", `${state.headSha}..${ref}`]).then(Number)
      : Promise.resolve(0),
    pullTemplate(cwd),
    restGet(cache, `/repos/${target}/pulls?state=open&head=${encodeURIComponent(`${owner}:${state.remoteBranch}`)}`),
    // "Closes #N" names an issue of the target, so only a pull request into the clone's own repo gets it
    target === slug ? linkedIssueOf(slug, state.remoteBranch).catch(() => null) : null,
  ]);
  const existing = existingPull(open);
  return {
    slug,
    targets,
    target,
    head: state.branch,
    remoteBranch: state.remoteBranch,
    headRef,
    defaultBranch,
    existingBase: existing ? branchName(open[0]?.base?.ref) : null,
    baseBranches,
    base,
    mergeBase: since,
    headSha: state.headSha,
    commits: log.commits,
    moreCommits: log.more,
    files: log.files,
    template,
    needsPush: state.needsPush,
    behind: Number.isFinite(behind) ? behind : 0,
    uncommitted: state.uncommitted,
    existing,
    closes,
  };
}

/**
 * What a pull request from the worktree's branch into `base` of `target` (the clone's repo by
 * default) would contain, with the warnings the dialog shows.
 */
export async function planPull(
  cache: Cache,
  cwd: string,
  slug: string,
  wanted: { target?: string; base?: string } = {},
): Promise<PullPlan> {
  const {
    headRef: _headRef,
    existingBase: _existingBase,
    defaultBranch,
    ...plan
  } = await prepare(cache, cwd, slug, wanted);
  // GitHub stacks no pull request of a fork; without an answer it can still be stacked from its page
  const stackPlan =
    plan.target === slug && plan.base !== defaultBranch
      ? await stackUnder(slug, plan.remoteBranch, plan.base).catch(() => null)
      : null;
  return { ...plan, stackPlan };
}

/** The commit messages and as much of the diff as fits, for an AI draft of the title and description. */
export async function pullDraftMaterial(cwd: string, plan: Omit<PullPlan, "stackPlan">): Promise<string> {
  if (!plan.mergeBase) throw new Error(`Fetch ${plan.base} first, so the commits of the branch are known`);
  if (plan.commits.length === 0) throw new Error(`${plan.head} has no commits that ${plan.base} lacks`);
  const messages = await rangeMessages(cwd, plan.mergeBase, plan.headSha);
  const files: CommitFile[] = [];
  let room = COMMIT_DIFF_BUDGET;
  for (const file of plan.files) {
    const patch = room > 0 ? await commitFileDiff(cwd, plan.headSha, file.path, plan.mergeBase) : null;
    if (patch && patch.length <= room) room -= patch.length;
    files.push({ path: file.path, kind: file.kind, patch });
  }
  return [
    `Branch: ${plan.head} into ${plan.base}`,
    `Commit messages, oldest first:\n${messages.map((message) => `---\n${message}`).join("\n")}`,
    `Diff:\n${commitMaterial(files)}`,
  ].join("\n\n");
}

/**
 * Push the worktree's branch when it needs it, open the pull request, then ask for the reviewers
 * and set the labels and assignees, and stack it when asked to. Those last steps may fail without undoing the pull request;
 * each failure is reported as a warning. An open pull request of the branch is refused, or with
 * `reuseOpen` returned as it is when it goes into the same base, so a retry never opens a second one.
 */
export async function createPull(
  cache: Cache,
  cwd: string,
  slug: string,
  request: NewPull,
  { reuseOpen = false }: { reuseOpen?: boolean } = {},
): Promise<CreatedPull> {
  const title = request.title.trim();
  if (!title) throw new Error("The pull request needs a title");
  const plan = await prepare(cache, cwd, slug, { target: request.target, base: request.base });
  const { expectedBranch } = request;
  if (expectedBranch !== undefined) {
    const head = await git(cwd, ["symbolic-ref", "--quiet", "HEAD"], { okCodes: [1] });
    if (plan.head !== expectedBranch || head.trim() !== `refs/heads/${expectedBranch}`)
      throw new Refusal(
        `The worktree is no longer on ${expectedBranch}. Reopen the composer from the intended branch.`,
      );
  }
  if (plan.existing && reuseOpen && plan.existingBase === plan.base) {
    return { slug: plan.target, number: plan.existing.number, url: plan.existing.url, warnings: [], existing: true };
  }
  if (plan.existing) throw new Error(`${plan.head} already has a pull request: #${plan.existing.number}`);
  // the pull request comes from the branch on origin, which may have another name than the local one
  if (plan.target === slug && plan.remoteBranch === plan.base) throw new Error("The branch is the base branch");
  if (plan.needsPush) {
    if (expectedBranch !== undefined) await pushTo(cwd, plan.remoteBranch, expectedBranch);
    else await (plan.remoteBranch === plan.head ? push(cwd) : pushTo(cwd, plan.remoteBranch));
  }
  const created = await restSend("POST", `/repos/${plan.target}/pulls`, {
    title,
    body: request.body,
    head: plan.headRef,
    base: plan.base,
    draft: request.draft,
  });
  // the reviewers, labels and assignees go to this number, so it must be one
  const number: unknown = created?.number;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) {
    throw new Error("GitHub did not say which pull request it opened; look for it on GitHub before trying again");
  }
  const warnings: string[] = [];
  const attempt = async (what: string, work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (error) {
      warnings.push(`${what}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const step = (what: string, pathname: string, body: unknown) => attempt(what, () => restSend("POST", pathname, body));
  if (request.reviewers.length > 0) {
    await step("Reviewers", `/repos/${plan.target}/pulls/${number}/requested_reviewers`, {
      reviewers: request.reviewers,
    });
  }
  if (request.labels.length > 0) {
    await step("Labels", `/repos/${plan.target}/issues/${number}/labels`, { labels: request.labels });
  }
  if (request.assignees.length > 0) {
    await step("Assignees", `/repos/${plan.target}/issues/${number}/assignees`, { assignees: request.assignees });
  }
  const { stackOn } = request;
  if (stackOn) {
    await attempt("Stack", () => stackNewPull(plan.target, number, plan.headRef, plan.base, stackOn));
  }
  return { slug: plan.target, number, url: created.html_url, warnings };
}

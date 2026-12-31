import type { QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { canCommit, type RepoRow } from "../shared/board.ts";
import type { Snapshot } from "../shared/types.ts";
import { changesQuery, issueQuery, pullPlanQuery, pullQuery, RequestError, readReleases } from "./api.ts";
import type { DraftTarget } from "./drafts.ts";
import { issueHref, pullHref, repoHref } from "./route.ts";

const LABELS: Record<DraftTarget["kind"], string> = {
  "new-issue": "New issue",
  "issue-edit": "Issue edit",
  "issue-comment": "Issue comment",
  "new-pull": "New pull request",
  "pull-edit": "Pull request edit",
  "pull-comment": "Pull request comment",
  commit: "Commit message",
  "commit-many": "Batch commit message",
  release: "Release notes",
  legacy: "Older draft",
};

/** The saved type and a description of the target, without opening or reading the editor. */
export function draftLabel(target: DraftTarget): { type: string; where: string } {
  const type = LABELS[target.kind];
  if ("slug" in target) return { type, where: `${target.slug} #${target.number}` };
  if (target.kind === "new-pull") return { type, where: [target.branch, target.path].filter(Boolean).join(" · ") };
  if (target.kind === "release") {
    return { type, where: [target.repoKey, target.sha.slice(0, 7)].filter(Boolean).join(" · ") };
  }
  if ("path" in target) return { type, where: target.path ?? "Worktrees to be selected" };
  return { type, where: target.kind === "new-issue" ? "Repository to be selected" : "Unknown target" };
}

function findWorktree(rows: readonly RepoRow[], path: string) {
  for (const row of rows) {
    const worktree = row.local?.worktrees.find((tree) => tree.path === path);
    if (worktree) return { row, worktree };
  }
  return null;
}

/** Why a draft can't resume, when its target can be checked from the board alone. */
export function unavailableDraft(target: DraftTarget, rows: readonly RepoRow[]): string | null {
  if (target.kind === "legacy") return "This draft uses an older key whose form could not be identified.";
  if ("slug" in target && !rows.some((row) => row.key === target.slug.toLowerCase())) {
    return "This repository is no longer on the board.";
  }
  if (target.kind === "release" && !rows.some((row) => row.key === target.repoKey && row.local)) {
    return "The repository no longer has a local clone on the board.";
  }
  if ("path" in target && target.path !== null) {
    const found = findWorktree(rows, target.path);
    if (!found) return "This worktree is no longer on the board.";
    const { row, worktree } = found;
    if (worktree.error) return "This worktree could not be read.";
    if (target.kind === "new-pull") {
      if (!target.branch) return "The draft does not identify its source branch.";
      if (worktree.branch !== target.branch) return "This worktree is no longer on the draft’s source branch.";
      if (!row.remote || row.remote.error) return "The repository’s GitHub data is unavailable.";
    }
    if (target.kind === "commit" && worktree.changed + worktree.untracked + worktree.conflicted === 0) {
      return "This worktree has no changes to commit.";
    }
    if (target.kind === "commit-many" && !canCommit(worktree)) {
      return "This worktree has no changes ready to commit.";
    }
  }
  return null;
}

/** Where the original editor is opened after its target is verified. */
export type DraftDestination =
  | { kind: "new-issue" }
  | { kind: "commit-many"; path: string | null }
  | { kind: "page"; href: string }
  | { kind: "new-pull"; href: string; branch: string }
  | { kind: "release"; href: string; reportVersion: string };

/**
 * Check that the editor still accepts this draft. Read the same data as the editor, without
 * submitting anything or including draft text in a request.
 */
export async function resolveDraft(
  target: DraftTarget,
  rows: readonly RepoRow[],
  snapshot: Snapshot,
  client: QueryClient,
): Promise<DraftDestination | string> {
  const unavailable = unavailableDraft(target, rows);
  if (unavailable) return unavailable;
  if (target.kind === "new-issue") return { kind: "new-issue" };
  if (target.kind === "commit-many") return { kind: "commit-many", path: target.path };
  if (target.kind === "commit" || target.kind === "new-pull") {
    const found = findWorktree(rows, target.path);
    if (!found) return "This worktree is no longer on the board.";
    if (target.kind === "commit") {
      const { head, changed, untracked, conflicted } = found.worktree;
      const query = changesQuery(target.path, `${head}:${changed}:${untracked}:${conflicted}`);
      const files = await client.fetchQuery({ ...query, retry: false });
      if (files.length === 0) return "This worktree has no changes to commit.";
      return { kind: "page", href: repoHref(found.row.key, { tab: "worktrees" }) };
    }
    const plan = await client.fetchQuery({ ...pullPlanQuery(target.path, "", ""), retry: false });
    if (plan.head !== target.branch) return "This worktree is no longer on the draft’s source branch.";
    if (plan.existing && plan.targets.length === 1) return "A pull request already exists for this branch.";
    return {
      kind: "new-pull",
      href: repoHref(found.row.key, { tab: "worktrees", newPull: target.path }),
      branch: target.branch,
    };
  }
  if (target.kind === "release") {
    const { releases, version } = await readReleases(client, snapshot);
    const release = releases.find(({ key }) => key === target.repoKey);
    if (!release) return "This repository is no longer in the release train.";
    const taggedSha = release.tagSha ?? (release.commitCount === 0 ? release.sha : null);
    const releaseTag = taggedSha === target.sha ? (release.tag ?? undefined) : undefined;
    if (!releaseTag && (release.sha ?? "") !== target.sha) return "The release now points to a different commit.";
    if (!releaseTag && release.commitCount === 0) return "There are no changes to release at this commit.";
    return { kind: "release", href: repoHref(target.repoKey, { tab: "release", releaseTag }), reportVersion: version };
  }
  if (!("slug" in target)) return "The original form could not be identified.";
  const { slug, number, kind } = target;
  try {
    if (kind === "issue-comment" || kind === "issue-edit") {
      const result = await client.fetchQuery({ ...issueQuery(slug, number), retry: false });
      if (!("issue" in result)) return "This number no longer points to an issue.";
      const allowed = kind === "issue-comment" ? result.issue.can.comment : result.issue.can.edit;
      if (!allowed) return "You no longer have permission to use this issue editor.";
      return { kind: "page", href: issueHref(slug, number) };
    }
    const pull = await client.fetchQuery({ ...pullQuery(slug, number), retry: false });
    if (kind === "pull-comment" && pull.state !== "OPEN") return "The pull request’s comment form is closed.";
    if (kind === "pull-edit" && !pull.can.edit) return "You no longer have permission to edit this pull request.";
    return { kind: "page", href: pullHref(slug, number) };
  } catch (error) {
    if (error instanceof RequestError && (error.status === 404 || error.status === 410 || error.status === 403)) {
      return "This issue or pull request is no longer accessible.";
    }
    throw error;
  }
}

/** Focus the requested field when its page, lazy dialog, or conversation panel is ready. */
export function useDraftEditorFocus(resume: { field: string; href: string } | null): void {
  useEffect(() => {
    if (!resume) return;
    const selector = `[data-draft-key="${CSS.escape(resume.field)}"]`;
    let frame = 0;
    const focus = () => {
      frame = 0;
      if (window.location.hash !== resume.href) return stop();
      const editor = document.querySelector<HTMLElement>(selector);
      if (!editor || editor.closest("[hidden], [aria-hidden=true]") || editor.matches(":disabled")) return;
      editor.focus();
      if (document.activeElement === editor) stop();
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(focus);
    };
    const observer = new MutationObserver(schedule);
    const stop = () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener("hashchange", stop);
    };
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden", "aria-hidden", "disabled"],
    });
    window.addEventListener("hashchange", stop);
    schedule();
    return stop;
  }, [resume]);
}

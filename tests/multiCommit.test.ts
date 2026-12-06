import { describe, expect, it } from "vitest";
import type { RepoRow } from "../src/shared/board.ts";
import type { WorktreeState } from "../src/shared/types.ts";
import { commitCandidates, multiCommitSteps } from "../src/web/components/MultiCommitDialog.tsx";

const worktree = (branch: string, extra: Partial<WorktreeState> = {}): WorktreeState => ({
  path: `/code/${branch}`,
  branch,
  head: "abc1234",
  upstream: null,
  ahead: 0,
  behind: 0,
  changed: 1,
  untracked: 0,
  conflicted: 0,
  isMain: false,
  ...extra,
});

const rows = [
  {
    key: "org/app",
    owner: "org",
    name: "app",
    local: {
      path: "/code/main",
      origin: "git@github.com:org/app.git",
      worktrees: [
        worktree("main"),
        worktree("feature"),
        worktree("clean", { changed: 0 }),
        worktree("stuck", { conflicted: 1 }),
      ],
    },
    remote: { slug: "org/app", defaultBranch: "main", pulls: [] },
  },
  {
    key: "/code/notes",
    owner: "local",
    name: "notes",
    local: { path: "/code/notes", origin: null, worktrees: [worktree("notes", { changed: 0, untracked: 2 })] },
    remote: null,
  },
] as unknown as RepoRow[];

describe("committing in several repos", () => {
  const candidates = commitCandidates(rows);

  it("offers every worktree with changes and no conflicts, named apart, with what each can do", () => {
    expect(
      candidates.map((candidate) => [candidate.label, candidate.branch, candidate.canPush, candidate.pull]),
    ).toEqual([
      // two worktrees of one repo are told apart by their branch
      ["org/app (main)", "main", true, null],
      ["org/app (feature)", "feature", true, { target: "org/app", base: "main" }],
      ["notes", "notes", false, null],
    ]);
  });

  it("uses each repo's own message or the shared one, and pushes or opens pull requests only where it can", () => {
    const steps = multiCommitSteps(
      candidates,
      {
        "/code/main": { files: ["a.txt"], message: "" },
        "/code/feature": { files: ["a.txt", "b.txt"], message: "" },
        "/code/notes": { files: ["n.md"], message: "Own note" },
      },
      "Bump version\n\nFor the release.",
      { push: true, pull: true },
    );
    expect(steps.map((step) => [step.candidate.path, step.message, step.push, step.pull?.base ?? null])).toEqual([
      ["/code/main", "Bump version\n\nFor the release.", true, null],
      ["/code/feature", "Bump version\n\nFor the release.", true, "main"],
      ["/code/notes", "Own note", false, null],
    ]);
    expect(steps[1]?.pull).toMatchObject({
      path: "/code/feature",
      target: "org/app",
      title: "Bump version",
      body: "For the release.",
      draft: false,
    });
  });

  it("skips repos with no files chosen yet, and opens no pull request without a push", () => {
    const steps = multiCommitSteps(
      candidates,
      { "/code/main": { files: null, message: "" }, "/code/feature": { files: ["a"], message: "" } },
      "Fix",
      { push: false, pull: true },
    );
    expect(steps.map((step) => [step.candidate.path, step.push, step.pull])).toEqual([["/code/feature", false, null]]);
  });
});

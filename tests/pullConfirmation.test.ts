// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PullDetail, PullThread, StackPlan } from "../src/shared/types.ts";
import { CONFIRM_GRACE_MS } from "../src/web/components/ConfirmDialog.tsx";
import { PullPage } from "../src/web/components/PullPage.tsx";
import { focusRow } from "../src/web/rowNav.ts";
import { emitShortcut } from "../src/web/shortcuts.ts";

const pull: PullDetail = {
  slug: "org/app",
  number: 5,
  title: "Add a feature",
  url: "https://github.com/org/app/pull/5",
  body: "",
  state: "OPEN",
  isDraft: false,
  author: "ann",
  viewerIsAuthor: false,
  can: { edit: false, close: false, reopen: false, deleteBranch: false, push: false, triage: false },
  headRef: "feature",
  baseRef: "main",
  crossRepository: false,
  stack: null,
  stackableOn: [],
  deleteBranchOnMerge: false,
  headSha: "abc",
  mergeable: "MERGEABLE",
  reviewDecision: null,
  checks: null,
  checkRuns: [],
  additions: 0,
  deletions: 0,
  changedFiles: 0,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  comments: [],
  reviews: [],
  threads: [],
  pendingReview: null,
  commits: [],
  commitCount: 0,
  forcePushes: [],
  reviewedSha: null,
  files: [],
  mergeMethods: ["squash"],
  autoMergeAllowed: false,
  autoMerge: null,
  labels: [],
  assignees: [],
  reviewers: [],
  closingIssues: [],
};

const stackedPull = (number: number, title: string, state: "OPEN" | "MERGED" = "OPEN") => ({
  number,
  title,
  state,
  isDraft: false,
});

function button(scope: ParentNode, label: string): HTMLButtonElement {
  const match = [...scope.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  if (!match) throw new Error(`No button labeled "${label}"`);
  return match;
}

function pressEnter(target: HTMLButtonElement, repeat: boolean) {
  // The DOM emulator dispatches the key event but does not activate the button's default action.
  if (target.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true })))
    target.click();
}

describe("pull request confirmations", () => {
  const mount = document.createElement("div");
  const write = vi.fn();
  let root: ReturnType<typeof createRoot>;
  let client: QueryClient;
  let stackPlan: StackPlan;

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        write(url, JSON.parse(String(init.body)));
        return Response.json({});
      }
      if (url.startsWith("/api/pull/bases?")) return Response.json({ branches: ["main", "feature", "release"] });
      if (url.startsWith("/api/pull/stack-plan?")) return Response.json(stackPlan);
      if (url.startsWith("/api/pull?")) return Response.json(pull);
      throw new Error(`Unexpected request: ${url}`);
    });
    write.mockClear();
    stackPlan = { under: [stackedPull(4, "Below")], base: "main", joins: null, added: [4], blocked: null };
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } } });
    client.setQueryData(["config"], { summaryAi: { provider: "none" } });
    client.setQueryData(["snapshot"], { local: [], remote: {}, greenMerges: [], retries: [] });
    client.setQueryData(["collisions", "[[],[]]"], []);
    client.setQueryData(["pull", pull.slug, pull.number], pull);
    localStorage.setItem("redpaw:draft:pull:org/app#5:comment", JSON.stringify("Looks good."));
    document.body.append(mount);
    root = createRoot(mount);
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(PullPage, { slug: pull.slug, number: pull.number, local: null, now: Date.now() }),
        ),
      );
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    mount.remove();
    client.clear();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("opens approval confirmation when Enter activates the Approve button", async () => {
    const approve = button(mount, "Approve");
    await act(async () => pressEnter(approve, false));
    expect(write).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Approve pull request #5?");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Looks good.");
  });

  it.each([
    ["pullApprove", "approve", "Approve"],
    ["pullMerge", "merge", "Merge"],
  ] as const)("%s writes only after a fresh confirmation", async (shortcut, action, label) => {
    const clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(1_000);
    const open = async () => {
      await act(async () => {
        emitShortcut(shortcut);
      });
      const dialog = document.querySelector('[role="dialog"]');
      expect(dialog?.textContent).toContain(`${label} pull request #5?`);
      return dialog!;
    };

    const cancelled = await open();
    expect(write).not.toHaveBeenCalled();
    await act(async () => button(cancelled, "Cancel").click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(write).not.toHaveBeenCalled();

    const dialog = await open();
    const confirm = await vi.waitFor(() => button(dialog, action === "approve" ? "Approve with comment" : label));
    expect(confirm.disabled).toBe(false);
    expect(document.activeElement).toBe(confirm);
    clock.mockReturnValue(1_000 + CONFIRM_GRACE_MS + 100);
    await act(async () => pressEnter(confirm, true));
    expect(write).not.toHaveBeenCalled();
    await act(async () => pressEnter(confirm, false));
    expect(write).toHaveBeenCalledExactlyOnceWith(
      `/api/pull/${action}`,
      expect.objectContaining({ slug: pull.slug, number: pull.number, body: "Looks good." }),
    );
  });

  const showPull = (change: Partial<PullDetail>) =>
    act(async () => {
      client.setQueryData(["pull", pull.slug, pull.number], { ...pull, ...change });
    });

  it("opens the pending review from the conversation and waits for a decision", async () => {
    await showPull({
      pendingReview: { id: "draft", head: pull.headSha, commentCount: 2, revision: "original", body: "Review summary" },
    });
    const view = await vi.waitFor(() => button(mount, "View pending review"));
    await act(async () => view.click());
    await act(async () => button(mount, "Submit pending review").click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("2 pending comments");
    expect(dialog.querySelector("textarea")?.value).toBe("Review summary");
    const submit = button(dialog, "Submit pending review");
    expect(submit.disabled).toBe(true);
    expect(write).not.toHaveBeenCalled();
    await act(async () => {
      const select = dialog.querySelector("select")!;
      select.value = "APPROVE";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    expect(write).toHaveBeenCalledExactlyOnceWith("/api/pull/inline-review", {
      action: "submit",
      slug: pull.slug,
      number: pull.number,
      head: pull.headSha,
      reviewId: "draft",
      revision: "original",
      event: "APPROVE",
      body: "Review summary",
    });
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
    expect(mount.textContent).not.toContain("Pending review on GitHub");
  });

  it("opens the comment composer from a changed gutter line with a keyboard", async () => {
    const file = {
      path: "src/a.txt",
      status: "added",
      additions: 1,
      deletions: 0,
      patch: "@@ -0,0 +1 @@\n+sample",
      reviewPatchId: "patch-a",
      viewed: "UNVIEWED" as const,
      url: `${pull.url}/files#diff-file`,
    };
    await showPull({ files: [file], changedFiles: 1, additions: 1 });
    await act(async () => {
      await vi.waitFor(() =>
        expect(client.getQueryData<PullDetail>(["pull", pull.slug, pull.number])?.files[0]?.path).toBe(file.path),
      );
    });
    await act(async () => emitShortcut("pullFiles"));
    await act(async () => mount.querySelector<HTMLButtonElement>('button[aria-label="Expand all"]')?.click());
    const line = await vi.waitFor(() => {
      const gutter = mount
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector<HTMLElement>("[data-review-number]");
      expect(gutter).toBeTruthy();
      return gutter!;
    });
    expect(line.getAttribute("aria-label")).toBe("Comment on added line 1");
    await act(async () =>
      line.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", composed: true, bubbles: true, cancelable: true }),
      ),
    );
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("src/a.txt, added line 1");
    expect(dialog?.textContent).toContain("Suggest a replacement");
    expect(dialog?.querySelector("a")?.href).toBe(file.url);
    expect(write).not.toHaveBeenCalled();
    await act(async () => button(dialog!, "Cancel").click());
    await act(async () => line.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true })));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("src/a.txt, added line 1");
  });

  it("filters and visits unresolved threads on files outside the diff", async () => {
    const thread = (id: string, isResolved = false, pending = false): PullThread => ({
      id,
      path: "previous.ts",
      line: null,
      side: "RIGHT",
      isResolved,
      pending,
      canReply: true,
      canResolve: true,
      canReopen: true,
      omittedReplies: 0,
      comments: [{ author: "ann", body: id, createdAt: pull.createdAt, url: `${pull.url}#${id}`, pending }],
    });
    await showPull({
      threads: [
        thread("First open"),
        thread("Resolved reply", true),
        thread("Draft reply", false, true),
        thread("Second open"),
      ],
    });
    const filter = await vi.waitFor(() => button(mount, "2 unresolved"));
    await act(async () => emitShortcut("pullFiles"));
    await act(async () => filter.click());
    expect(mount.textContent).not.toContain("Resolved reply");
    expect(mount.textContent).not.toContain("Draft reply");
    await act(async () => emitShortcut("pullNextThread"));
    expect(document.activeElement?.textContent).toContain("First open");
    await act(async () => emitShortcut("pullNextThread"));
    expect(document.activeElement?.textContent).toContain("Second open");
  });

  it("marks a changed file viewed only after leaving the outside-diff thread", async () => {
    const outside: PullThread = {
      id: "previous-thread",
      path: "previous.ts",
      line: null,
      side: "RIGHT",
      isResolved: false,
      pending: false,
      canReply: false,
      canResolve: false,
      canReopen: false,
      omittedReplies: 0,
      comments: [
        {
          author: "ann",
          body: "Outside the diff",
          createdAt: pull.createdAt,
          url: `${pull.url}#previous-thread`,
          pending: false,
        },
      ],
    };
    const file = {
      path: "changed.ts",
      patch: null,
      status: "modified",
      additions: 1,
      deletions: 0,
      viewed: "UNVIEWED" as const,
      url: `${pull.url}/files#changed`,
    };
    await showPull({ files: [file], changedFiles: 1, threads: [outside] });
    await act(async () => emitShortcut("pullFiles"));
    const row = await vi.waitFor(() => {
      const summary = mount.querySelector<HTMLElement>('summary[data-item="changed.ts"]');
      expect(summary).toBeTruthy();
      return summary!;
    });
    vi.spyOn(row, "getClientRects").mockReturnValue([new DOMRect()] as unknown as DOMRectList);
    await act(async () => focusRow(row));
    await act(async () => emitShortcut("pullNextThread"));
    expect(document.activeElement?.textContent).toContain("Outside the diff");
    await act(async () => emitShortcut("pullViewed"));
    expect(write).not.toHaveBeenCalled();
    await act(async () => focusRow(row));
    await act(async () => emitShortcut("pullViewed"));
    expect(write).toHaveBeenCalledExactlyOnceWith("/api/pull/viewed", {
      slug: pull.slug,
      number: pull.number,
      path: file.path,
      viewed: true,
    });
  });
  const pencil = () => mount.querySelector<HTMLButtonElement>('button[aria-label^="Change the base branch"]');

  const openBase = async () => {
    // the query client tells the page a moment later
    const found = await vi.waitFor(() => {
      const shown = pencil();
      if (!shown) throw new Error("No button to change the base branch");
      return shown;
    });
    await act(async () => found.click());
  };

  it("changes the base branch only to a branch picked and confirmed", async () => {
    expect(pencil()).toBeNull(); // the viewer cannot edit it
    await showPull({ can: { ...pull.can, edit: true }, autoMerge: { method: "squash", by: "ann" } });
    const clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(1_000);
    await openBase();
    const dialog = document.querySelector('[role="dialog"]')!;
    const select = dialog.querySelector("select")!;
    await vi.waitFor(() => expect(select.disabled).toBe(false));
    // neither the base it has nor its own branch
    expect([...select.options].map((option) => option.value)).toEqual(["", "release"]);
    expect(dialog.textContent).toContain("That is turned off");
    const confirm = button(dialog, "Change base branch");
    expect(confirm.disabled).toBe(true);
    await act(async () => {
      select.value = "release";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    clock.mockReturnValue(1_000 + CONFIRM_GRACE_MS + 100);
    await act(async () => confirm.click());
    expect(write).toHaveBeenCalledExactlyOnceWith(
      "/api/pull/base",
      expect.objectContaining({ slug: pull.slug, number: pull.number, base: "release", was: "main" }),
    );
  });

  it("offers no base for a stacked pull request", async () => {
    await showPull({ can: { ...pull.can, edit: true }, stack: { number: 3, base: "main", pulls: [] } });
    await openBase();
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("GitHub stack");
    expect(dialog.textContent).toContain("Someone who may push to the repository has to unstack it first.");
    expect(dialog.querySelector("select")).toBeNull();
    expect(button(dialog, "Change base branch").disabled).toBe(true);
  });

  const openStack = async () => {
    const found = await vi.waitFor(() => button(mount, "Stack on #4"));
    await act(async () => found.click());
    return document.querySelector('[role="dialog"]')!;
  };
  const offered = { baseRef: "below", stackableOn: [{ number: 4, title: "Below" }] };

  it("stacks it on the pull requests the dialog showed, once confirmed", async () => {
    const clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(1_000);
    await showPull({ ...offered, can: { ...pull.can, push: true } });
    const dialog = await openStack();
    await vi.waitFor(() => expect(dialog.textContent).toContain("a new stack of 2 pull requests"));
    // the top one first
    expect([...dialog.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
      "#5 Add a feature",
      "#4 Below",
      "into main",
    ]);
    const confirm = button(dialog, "Stack");
    await vi.waitFor(() => expect(confirm.disabled).toBe(false));
    clock.mockReturnValue(1_000 + CONFIRM_GRACE_MS + 100);
    await act(async () => confirm.click());
    expect(write).toHaveBeenCalledExactlyOnceWith(
      "/api/pull/stack",
      expect.objectContaining({ slug: pull.slug, number: pull.number, under: [4] }),
    );
  });

  it("says why it cannot be stacked, and offers nothing to who may not push", async () => {
    await showPull(offered);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(mount.textContent).not.toContain("Stack on #4");
    stackPlan = { ...stackPlan, blocked: "#4 is not at the top of its stack" };
    await showPull({ ...offered, can: { ...pull.can, push: true } });
    const dialog = await openStack();
    await vi.waitFor(() => expect(dialog.textContent).toContain("It cannot be stacked: #4 is not at the top"));
    expect(button(dialog, "Stack").disabled).toBe(true);
  });

  it("shows the stack it is in, and does not merge it before the open ones below", async () => {
    const pulls = [stackedPull(3, "First", "MERGED"), stackedPull(4, "Below"), stackedPull(5, "Add a feature")];
    await showPull({ stack: { number: 9, base: "main", pulls } });
    const list = await vi.waitFor(() => {
      const shown = mount.querySelector('ol[aria-label^="Stack"]');
      if (!shown) throw new Error("No stack");
      return shown;
    });
    expect(list.querySelector('[aria-current="true"]')?.textContent).toContain("#5");
    expect(mount.textContent).toContain("3 of 3 from the bottom");
    expect(mount.textContent).toContain("It is stacked on #4; merge #4 first.");
    expect(button(mount, "Merge").disabled).toBe(true);
  });

  it("takes the stack apart once confirmed, and only for who may push", async () => {
    const clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(1_000);
    const pulls = [stackedPull(3, "First", "MERGED"), stackedPull(4, "Below"), stackedPull(5, "Add a feature")];
    const stack = { number: 9, base: "main", pulls };
    await showPull({ stack });
    await vi.waitFor(() => expect(mount.textContent).toContain("3 of 3 from the bottom"));
    expect(mount.textContent).not.toContain("Unstack");
    await showPull({ stack, can: { ...pull.can, push: true } });
    const open = await vi.waitFor(() => button(mount, "Unstack"));
    await act(async () => open.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect.soft(dialog.textContent).toContain("#4, #5 will no longer be in a stack, except one queued to merge.");
    // one stacked on top meanwhile is not taken out unseen: the server refuses the list shown
    await showPull({ stack: { ...stack, pulls: [...pulls, stackedPull(6, "New")] }, can: { ...pull.can, push: true } });
    await vi.waitFor(() => expect(mount.textContent).toContain("3 of 4 from the bottom"));
    expect.soft(dialog.textContent).toContain("#4, #5 will no longer be");
    clock.mockReturnValue(1_000 + CONFIRM_GRACE_MS + 100);
    await act(async () => button(dialog, "Unstack").click());
    expect(write).toHaveBeenCalledExactlyOnceWith(
      "/api/pull/unstack",
      expect.objectContaining({ slug: pull.slug, number: pull.number, leaving: [4, 5] }),
    );
  });
});

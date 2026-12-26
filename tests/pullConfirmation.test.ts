// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PullDetail } from "../src/shared/types.ts";
import { CONFIRM_GRACE_MS } from "../src/web/components/ConfirmDialog.tsx";
import { PullPage } from "../src/web/components/PullPage.tsx";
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

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        write(url, JSON.parse(String(init.body)));
        return Response.json({});
      }
      if (url.startsWith("/api/pull?")) return Response.json(pull);
      throw new Error(`Unexpected request: ${url}`);
    });
    write.mockClear();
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
});

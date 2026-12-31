// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { BulkSyncPreview } from "../src/shared/types.ts";
import { BulkDialog } from "../src/web/components/BulkDialog.tsx";

it("confirms just the checked pull targets and shows a streamed skip", async () => {
  const clone = "/repos/app";
  const preview = (
    [
      { kind: "worktree", path: "/worktrees/topic", branch: "topic", refs: "topic refs", skip: null },
      { kind: "default", path: clone, branch: "main", refs: "default refs", skip: null },
      {
        kind: "worktree",
        path: "/worktrees/scratch",
        branch: "scratch",
        refs: null,
        skip: "No usable upstream branch",
      },
    ] as const
  ).map(
    ({ skip, kind, path, branch, refs }) =>
      ({
        target: { kind, clone, path, branch, refs },
        name: "org/app",
        upstream: skip ? null : `origin/${branch}`,
        ahead: skip ? null : 0,
        behind: skip ? null : 2,
        fetchedAt: "2020-01-01T00:00:00Z",
        stale: true,
        skip,
      }) satisfies BulkSyncPreview,
  );
  const requests = vi.fn();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    requests(url, JSON.parse(String(init.body)));
    if (url === "/api/git/bulk/preview") return Response.json(preview);
    return new Response(
      `${JSON.stringify({ total: 1 })}\n${JSON.stringify({
        result: {
          path: clone,
          clone,
          name: "org/app (main, idle default)",
          ok: false,
          skipped: true,
          message: "The upstream changed",
        },
      })}\n`,
    );
  });

  const mount = document.createElement("div");
  document.body.append(mount);
  const root = createRoot(mount);
  const client = new QueryClient();
  try {
    await act(async () =>
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(BulkDialog, {
            action: "pull",
            group: "Stack",
            onClose: () => {},
          }),
        ),
      ),
    );
    const dialog = await vi.waitFor(() => {
      const dialog = document.querySelector('[role="dialog"]');
      expect(dialog?.textContent).toContain("2 selected");
      if (!dialog) throw new Error("Missing sync dialog");
      return dialog;
    });
    const [first, second, third] = dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(first?.checked).toBe(true);
    expect(second?.checked).toBe(true);
    expect(third?.disabled).toBe(true);
    expect(dialog.textContent).toContain("No usable upstream branch");
    expect(dialog.textContent).toContain("origin/main · 0 ahead · 2 behind");
    expect(dialog.textContent).toContain("may be stale");

    await act(async () => first?.click());
    expect(requests.mock.calls).toEqual([["/api/git/bulk/preview", { action: "pull", group: "Stack" }]]);
    const confirm = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Pull 1 selected");
    expect(confirm?.disabled).toBe(false);
    await act(async () => confirm?.click());

    expect(requests.mock.lastCall).toEqual([
      "/api/git/bulk",
      { action: "pull", group: "Stack", targets: [preview[1]?.target] },
    ]);
    await vi.waitFor(() => {
      expect(dialog.textContent).toContain("0 succeeded, 0 failed, 1 skipped.");
      expect(dialog.textContent).toContain("Skipped · The upstream changed");
    });
  } finally {
    await act(async () => root.unmount());
    mount.remove();
    client.clear();
    vi.unstubAllGlobals();
  }
});

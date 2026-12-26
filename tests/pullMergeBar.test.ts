// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FoundPull, MergePreview } from "../src/shared/types.ts";
import { PullMergeBar } from "../src/web/components/PullMergeBar.tsx";
import { emitShortcut } from "../src/web/shortcuts.ts";

const picked: FoundPull[] = [7, 8].map((number) => ({
  slug: "o/a",
  number,
  title: `Change ${number}`,
  url: `https://github.com/o/a/pull/${number}`,
  updatedAt: "2026-01-01T00:00:00Z",
  author: "ann",
  assignees: [],
  labels: [],
  state: "open",
  isDraft: false,
}));
const previews: MergePreview[] = picked.map(({ slug, number, title }) => ({
  slug,
  number,
  title,
  headSha: `${number}`.repeat(40),
  open: true,
  isDraft: false,
  mergeable: "MERGEABLE",
  mergeState: "CLEAN",
  checks: "SUCCESS",
  changesRequested: false,
  baseRef: "main",
  ownHeadRef: `change-${number}`,
  mergeMethod: "squash",
  bot: false,
  approved: false,
}));

describe("the merge shortcut of a pull request list", () => {
  const mount = document.createElement("div");
  const requests = vi.fn();
  let root: ReturnType<typeof createRoot>;
  let client: QueryClient;

  const show = (selected: FoundPull[]) =>
    act(async () =>
      root.render(
        createElement(QueryClientProvider, { client }, createElement(PullMergeBar, { selected, onClear: () => {} })),
      ),
    );

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    requests.mockClear();
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      requests(init?.method ?? "GET", url.split("?")[0]);
      return Response.json(previews);
    });
    client = new QueryClient({ defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } } });
    client.setQueryData(["config"], {});
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    mount.remove();
    client.clear();
    vi.unstubAllGlobals();
  });

  it("asks to merge the ticked pull requests together, and merges none by itself", async () => {
    await show(picked);
    let handled = false;
    await act(async () => {
      handled = emitShortcut("listMerge");
    });
    expect(handled).toBe(true);
    const dialog = await vi.waitFor(() => {
      const found = document.querySelector('[role="dialog"]');
      if (!found) throw new Error("No dialog yet");
      return found;
    });
    expect(dialog.textContent).toContain("Merge 2 pull requests");
    expect(requests.mock.calls).toEqual([["GET", "/api/pulls/merge-preview"]]);
  });

  it("is left to the row moved to while none is ticked", async () => {
    await show([]);
    expect(emitShortcut("listMerge")).toBe(false);
    expect(requests).not.toHaveBeenCalled();
  });
});

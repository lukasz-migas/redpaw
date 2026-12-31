// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ForgottenRepo, StashPreview, StashTarget } from "../src/shared/types.ts";
import { ForgottenWork } from "../src/web/components/ForgottenWork.tsx";

const clone = "/repos/app";
const clean: StashTarget = {
  path: "/repos/app-clean",
  branch: "recovery",
  head: "b".repeat(40),
  changed: 0,
  untracked: 0,
  conflicted: 0,
};
const dirty = { ...clean, path: clone, branch: "main", changed: 1 };
const preview: StashPreview = {
  stash: { name: "stash@{0}", oid: "a".repeat(40), message: "Saved work", date: "2026-01-01T00:00:00Z" },
  files: [],
  targets: [dirty, clean],
};
const repo: ForgottenRepo = {
  path: clone,
  name: "app",
  slug: null,
  stashes: [preview.stash],
  unpushed: [],
  stale: [],
  merged: [],
};

describe("stash recovery dialog", () => {
  const mount = document.createElement("div");
  const write = vi.fn();
  let client: QueryClient;
  let root: ReturnType<typeof createRoot>;
  let response: Response;
  let repos: ForgottenRepo[];
  const dialog = () => document.querySelector('[role="dialog"]');
  const button = (label: string) =>
    [...(dialog()?.querySelectorAll("button") ?? [])].find((item) => item.textContent === label);
  const choose = (select: HTMLSelectElement, value: string) =>
    act(async () => {
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === "/api/git/stash-apply") {
        write(JSON.parse(String(init?.body)));
        return response;
      }
      if (url === "/api/forgotten") return Response.json(repos);
      if (url.startsWith("/api/git/stash?")) return Response.json(preview);
      throw new Error(`Unexpected request: ${url}`);
    });
    repos = [repo];
    write.mockClear();
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(["config"], { forgottenKinds: ["stashes"] });
    client.setQueryData(["forgotten"], repos);
    document.body.append(mount);
    root = createRoot(mount);
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client }, createElement(ForgottenWork, { now: Date.now() })));
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    mount.remove();
    vi.unstubAllGlobals();
  });

  async function open(): Promise<HTMLSelectElement> {
    await act(async () => {
      mount.querySelector("button")?.click();
      await import("../src/web/components/StashDialog.tsx");
    });
    return vi.waitFor(async () => {
      await act(async () => {});
      const select = dialog()?.querySelector("select");
      expect(select).toBeTruthy();
      return select!;
    });
  }

  it("keeps the apply refusal visible when the last stash disappears from Forgotten work", async () => {
    const select = await open();
    await choose(select, clean.path);
    repos = [];
    response = Response.json({ error: "The previewed stash is no longer in this clone" }, { status: 400 });
    await act(async () => button("Apply and keep stash")?.click());
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(mount.textContent).not.toContain("Saved work");
      expect(dialog()?.textContent ?? "").toContain("The previewed stash is no longer in this clone");
    });
  });

  it("applies only to a clean target and shows conflicts returned by Git", async () => {
    const select = await open();
    expect(button("Apply and keep stash")?.disabled).toBe(true);
    await choose(select, dirty.path);
    expect(button("Apply and keep stash")?.disabled).toBe(true);
    await choose(select, clean.path);
    expect(button("Apply and keep stash")?.disabled).toBe(false);
    response = Response.json({
      path: clean.path,
      files: [{ path: "a.txt", kind: "conflicted", staged: false }],
      error: "Merge conflict",
    });
    await act(async () => button("Apply and keep stash")?.click());
    expect(write).toHaveBeenCalledExactlyOnceWith({
      clone,
      oid: preview.stash.oid,
      path: clean.path,
      head: clean.head,
      branch: clean.branch,
    });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(dialog()?.textContent).toContain("Apply left 1 conflicted file");
    });
    expect(dialog()?.querySelector('[aria-label="Affected files"]')?.textContent).toContain("a.txt");
  });
});

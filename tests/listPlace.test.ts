// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivityItem } from "../src/shared/types.ts";
import { ActivityTab } from "../src/web/components/ActivityTab.tsx";
import {
  goToPullBeside,
  pullBeside,
  repoListAddress,
  requestMerge,
  rowToReturnTo,
  takeMergeRequest,
  trackListPlace,
  useListPlace,
} from "../src/web/listPlace.ts";

const [one, two, three] = ["#/pull/org/app/1", "#/pull/org/app/2", "#/pull/org/lib/3"] as const;

describe("the row to return to", () => {
  const rows = [one, two, three].map((href) => ({ href, id: href }));

  it("is the one the user left from or the nearest row that remains", () => {
    expect(rowToReturnTo({ rows, current: 1 }, [one, two, three])).toBe(1);
    expect(rowToReturnTo({ rows, current: 1 }, [one, three])).toBe(1);
    expect(rowToReturnTo({ rows, current: 2 }, [one, two])).toBe(1);
    expect(rowToReturnTo({ rows, current: 1 }, ["#/pull/org/new/9"])).toBe(-1);
  });
});

describe("the pull request beside the one shown", () => {
  it("follows the list across repos, skipping non-pull rows and the same pull request", () => {
    const rows = [one, "#/pull/Org/App/1", "#/issue/org/app/8", two, three];
    expect(pullBeside(rows, 0, 1)).toBe(3);
    expect(pullBeside(rows, 3, 1)).toBe(4);
    expect(pullBeside(rows, 3, -1)).toBe(1);
  });

  it("stops at both ends and starts before the list when the current pull request is absent", () => {
    expect(pullBeside([one, two], 1, 1)).toBe(-1);
    expect(pullBeside([one, two], 0, -1)).toBe(-1);
    expect(pullBeside([one, two], -1, 1)).toBe(0);
    expect(pullBeside([one, two], -1, -1)).toBe(-1);
    expect(pullBeside([], -1, 1)).toBe(-1);
  });
});

function RepoList() {
  const list = useRef<HTMLDivElement>(null);
  useListPlace(list);
  return createElement(
    "div",
    { ref: list },
    [one, three].map((href) => createElement("a", { key: href, href, "data-row": "" }, href)),
  );
}

describe("the place kept while a page is open", () => {
  const mount = document.createElement("div");
  let root: ReturnType<typeof createRoot>;
  let stopTracking: () => void;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.append(mount);
    root = createRoot(mount);
    stopTracking = trackListPlace();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    mount.remove();
    stopTracking();
    sessionStorage.clear();
    vi.unstubAllGlobals();
  });

  it("uses the source list only for the history entry opened from it", async () => {
    const address = "#/repo/org/app?tab=pulls&state=merged&author=%40me";
    history.replaceState(null, "", address);
    await act(async () => root.render(createElement(RepoList)));
    mount.querySelector<HTMLAnchorElement>(`a[href="${one}"]`)?.click();
    expect(location.hash).toBe(one);
    expect(repoListAddress("org/app", "pulls")).toBe(address);
    expect(repoListAddress("org/app", "issues")).toBeNull();
    expect(repoListAddress("org/lib", "pulls")).toBeNull();
    const entries = history.length;
    expect(goToPullBeside({ slug: "org/app", number: 1 }, [1, 2], 1)).toBe(true);
    expect(location.hash).toBe(three);
    expect(history.length).toBe(entries);

    // An independent open of the same PR, as the command palette does after returning to the list.
    history.back();
    expect(location.hash).toBe(address);
    location.hash = one;
    expect(repoListAddress("org/app", "pulls")).toBeNull();
    expect(goToPullBeside({ slug: "org/app", number: 1 }, [1, 2], 1)).toBe(true);
    expect(location.hash).toBe(two);
  });

  it("restores the exact activity entry and uses the order of the displayed groups", async () => {
    const from = "2026-01-01";
    const to = "2026-01-03";
    const address = `#/activity?from=${from}&to=${to}`;
    const item = (kind: ActivityItem["kind"], repo: string, number: number, day: string): ActivityItem => ({
      kind,
      repo,
      title: `${repo} #${number}`,
      date: `${day}T12:00:00Z`,
      number,
      url: `https://github.com/${repo}/pull/${number}`,
      sha: null,
      key: null,
    });
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } } });
    client.setQueryData(["config"], { summaryAi: { provider: "none" } });
    client.setQueryData(["activity", from, to], {
      problems: [],
      items: [
        item("pull-opened", "org/app", 1, from),
        item("pull-opened", "org/app", 2, to),
        item("pull-merged", "org/app", 1, to),
        item("pull-opened", "org/lib", 3, from),
      ],
    });
    history.replaceState(null, "", address);
    const activity = createElement(QueryClientProvider, { client }, createElement(ActivityTab));
    const linksToOne = () => [...mount.querySelectorAll<HTMLAnchorElement>(`a[data-row][href="${one}"]`)];
    await act(async () => root.render(activity));
    expect(linksToOne()).toHaveLength(2);
    window.scrollTo(0, 120);
    await act(async () => {
      linksToOne()[1]?.click();
      expect(location.hash).toBe(one);
      expect(goToPullBeside({ slug: "org/app", number: 1 }, [1, 2], 1)).toBe(true);
      expect(location.hash).toBe(three);
      expect(goToPullBeside({ slug: "org/lib", number: 3 }, [], -1)).toBe(true);
      expect(location.hash).toBe(one);
      root.render(null);
    });

    for (let visit = 0; visit < 2; visit++) {
      window.scrollTo(0, 0);
      history.back();
      expect(location.hash).toBe(address);
      await act(async () => root.render(activity));
      await vi.waitFor(() => expect(document.activeElement).toBe(linksToOne()[1]));
      expect(window.scrollY).toBe(120);
      await act(async () => {
        root.render(null);
        history.forward();
      });
      expect(location.hash).toBe(one);
    }
    client.clear();
  });

  it("restores the original list after visiting another list and opening one of its rows", async () => {
    const address = "#/pulls";
    const otherAddress = "#/repo/org/app?tab=pulls";
    const link = (href: string) => mount.querySelector<HTMLAnchorElement>(`a[href="${href}"]`)!;

    history.replaceState(null, "", address);
    await act(async () => root.render(createElement(RepoList)));
    window.scrollTo(0, 80);
    link(one).click();
    expect(location.hash).toBe(one);
    expect(goToPullBeside({ slug: "org/app", number: 1 }, [], 1)).toBe(true);
    expect(location.hash).toBe(three);
    await act(async () => root.render(null));

    location.hash = otherAddress;
    await act(async () => root.render(createElement(RepoList)));
    window.scrollTo(0, 160);
    link(one).click();
    expect(location.hash).toBe(one);
    await act(async () => root.render(null));

    history.back();
    expect(location.hash).toBe(otherAddress);
    await act(async () => root.render(createElement(RepoList)));
    await vi.waitFor(() => expect(document.activeElement).toBe(link(one)));
    expect(window.scrollY).toBe(160);

    await act(async () => root.render(null));
    history.back();
    expect(location.hash).toBe(three);
    window.scrollTo(0, 0);
    history.back();
    expect(location.hash).toBe(address);
    await act(async () => root.render(createElement(RepoList)));
    await vi.waitFor(() => expect(document.activeElement).toBe(link(three)));
    expect(window.scrollY).toBe(80);
  });
});

describe("opening a pull request to merge it", () => {
  it("asks once, and only for that pull request", () => {
    requestMerge(one);
    expect(takeMergeRequest("org/app", 1)).toBe(true);
    expect(takeMergeRequest("org/app", 1)).toBe(false);
    requestMerge(one);
    expect(takeMergeRequest("org/app", 2)).toBe(false);
    expect(takeMergeRequest("org/app", 1)).toBe(false);
  });
});

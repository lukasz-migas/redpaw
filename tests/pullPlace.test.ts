// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PullDetail, PullFile } from "../src/shared/types.ts";
import { type DiffScope, PullFiles } from "../src/web/components/PullFiles.tsx";
import {
  lineAt,
  MAX_PLACES,
  type PullPlace,
  readPullPlace,
  rowOfLine,
  sameScope,
  savePullPlace,
} from "../src/web/pullPlace.ts";

const place: PullPlace = {
  head: "h1",
  scope: { kind: "all" },
  path: "b.ts",
  open: true,
  viewed: false,
  line: { side: "RIGHT", number: 31 },
};

beforeEach(() => localStorage.clear());

describe("the place kept for a pull request", () => {
  it("is read back for the same head commit only", () => {
    savePullPlace("Org/App", 5, place);
    expect(readPullPlace("org/app", 5, "h1")).toMatchObject(place);
    expect(readPullPlace("org/app", 5, "h2")).toBeNull();
    expect(readPullPlace("org/app", 6, "h1")).toBeNull();
    savePullPlace("org/app", 5, null);
    expect(readPullPlace("org/app", 5, "h1")).toBeNull();
  });

  it("is kept for the pull requests read last, and storage holding something else is no place", () => {
    for (let number = 1; number <= MAX_PLACES + 1; number++) savePullPlace("org/app", number, place);
    expect(readPullPlace("org/app", 1, "h1")).toBeNull();
    expect(readPullPlace("org/app", 2, "h1")).not.toBeNull();
    for (const other of ["{", "7", "null"]) {
      localStorage.setItem("redpaw-pull-places", other);
      expect(readPullPlace("org/app", 2, "h1")).toBeNull();
    }
  });

  it("tells the changes of one commit from those of another", () => {
    expect(sameScope({ kind: "all" }, { kind: "all" })).toBe(true);
    expect(sameScope({ kind: "all" }, { kind: "since" })).toBe(false);
    expect(sameScope({ kind: "commit", sha: "a" }, { kind: "commit", sha: "a" })).toBe(true);
    expect(sameScope({ kind: "commit", sha: "a" }, { kind: "commit", sha: "b" })).toBe(false);
  });
});

describe("the line at the top of the page", () => {
  /** A drawn diff, with each line as its number, its type and where it starts; lines are 20 px high. */
  const drawn = (columns: Record<string, [number, string, number][]>) => {
    const box = document.createElement("div");
    const root = box.appendChild(document.createElement("div")).attachShadow({ mode: "open" });
    for (const [column, lines] of Object.entries(columns)) {
      const code = root.appendChild(document.createElement("code"));
      code.setAttribute(column, "");
      for (const [number, type, top] of lines) {
        const row = code.appendChild(document.createElement("div"));
        row.dataset.line = `${number}`;
        row.dataset.lineType = type;
        row.getBoundingClientRect = () => ({ top, bottom: top + 20 }) as DOMRect;
      }
    }
    return box;
  };

  it("is a removed line or one of the new side in a unified diff", () => {
    const box = drawn({
      "data-unified": [
        [1, "context", 0],
        [2, "change-deletion", 20],
        [2, "change-addition", 40],
      ],
    });
    expect(lineAt(box, 10)).toEqual({ side: "RIGHT", number: 1 });
    expect(lineAt(box, 30)).toEqual({ side: "LEFT", number: 2 });
    expect(lineAt(box, 50)).toEqual({ side: "RIGHT", number: 2 });
    expect(lineAt(box, 90)).toBeNull();
    expect(rowOfLine(box, { side: "LEFT", number: 2 })?.dataset.lineType).toBe("change-deletion");
    // a line not shown now, such as one that was expanded: the next one, else the last
    const near = (number: number) => rowOfLine(drawn({ "data-unified": gap }), { side: "RIGHT", number })?.dataset.line;
    const gap: [number, string, number][] = [
      [3, "context", 0],
      [40, "context", 20],
    ];
    expect([near(3), near(17), near(90)]).toEqual(["3", "40", "40"]);
    expect(rowOfLine(document.createElement("div"), { side: "RIGHT", number: 3 })).toBeUndefined();
  });

  it("is named by the new side where both sides have it", () => {
    const box = drawn({
      "data-deletions": [
        [7, "context", 0],
        [8, "change-deletion", 20],
      ],
      "data-additions": [
        [9, "context", 0],
        [10, "context", 40],
      ],
    });
    expect(lineAt(box, 10)).toEqual({ side: "RIGHT", number: 9 });
    expect(lineAt(box, 30)).toEqual({ side: "LEFT", number: 8 });
  });
});

describe("showing the changed files again", () => {
  const mount = document.createElement("div");
  let root: ReturnType<typeof createRoot>;
  const client = new QueryClient();
  const onScope = vi.fn();
  // without a patch the diff viewer, which needs a real browser, is not drawn
  const file = (path: string, viewed: PullFile["viewed"]): PullFile => ({
    path,
    status: "modified",
    additions: 1,
    deletions: 1,
    patch: null,
    url: `https://github.com/org/app/pull/5/files#${path}`,
    viewed,
  });

  const show = async (viewed: PullFile["viewed"], scope: DiffScope = { kind: "all" }) => {
    const pull = {
      slug: "org/app",
      number: 5,
      url: "https://github.com/org/app/pull/5",
      headSha: "h1",
      reviewedSha: null,
      commits: [],
      commitCount: 0,
      changedFiles: 3,
      additions: 3,
      deletions: 3,
      threads: [],
      files: [file("a.ts", "UNVIEWED"), file("b.ts", viewed), file("c.ts", "UNVIEWED")],
    } as unknown as PullDetail;
    const props = { pull, now: 0, scope, onScope, active: true, onShow: () => {} };
    await act(async () =>
      root.render(createElement(QueryClientProvider, { client }, createElement(PullFiles, { ...props }))),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  };
  const at = () => document.activeElement?.getAttribute("data-item") ?? null;
  const opened = () =>
    [...mount.querySelectorAll("details[open] summary")].map((each) => each.getAttribute("data-item"));

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", async () => Response.json({ error: "not served here" }, { status: 503 }));
    onScope.mockClear();
    document.body.append(mount);
    root = createRoot(mount);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  it("returns to the file left open", async () => {
    savePullPlace("org/app", 5, { ...place, line: null });
    await show("UNVIEWED");
    expect([at(), opened()]).toEqual(["b.ts", ["b.ts"]]);
  });

  it("goes on to the next file to view when that one was viewed since", async () => {
    savePullPlace("org/app", 5, place);
    await show("VIEWED");
    expect([at(), opened()]).toEqual(["c.ts", ["c.ts"]]);
  });

  it("stays on a viewed file that was opened again", async () => {
    savePullPlace("org/app", 5, { ...place, viewed: true, line: null });
    await show("VIEWED");
    expect([at(), opened()]).toEqual(["b.ts", ["b.ts"]]);
  });

  it("starts at the top after a push", async () => {
    savePullPlace("org/app", 5, { ...place, head: "h0" });
    await show("UNVIEWED");
    expect([at(), opened()]).toEqual([null, []]);
  });

  it("shows the changes of the commit read last, but not over ones picked now", async () => {
    savePullPlace("org/app", 5, { ...place, scope: { kind: "commit", sha: "c1" } });
    await show("UNVIEWED", { kind: "commit", sha: "c2" });
    expect(onScope).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    root = createRoot(mount);
    await show("UNVIEWED");
    expect(onScope).toHaveBeenCalledWith({ kind: "commit", sha: "c1" });
  });
});

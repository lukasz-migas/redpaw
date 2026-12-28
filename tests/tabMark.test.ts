// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoRow } from "../src/shared/board.ts";
import type { IssueSummary, PullSummary, RemoteRepo } from "../src/shared/types.ts";
import type { Alert } from "../src/web/alerts.ts";
import { boardChanged, tabTitle, useTabMark } from "../src/web/tabMark.ts";

const issue = { number: 1, updatedAt: "2026-12-01T00:00:00Z" } as IssueSummary;
const pull = { number: 2, updatedAt: "2026-12-01T00:00:00Z", checks: "PENDING" } as PullSummary;

function board(remote: Partial<RemoteRepo> = {}, rest: Partial<RepoRow> = {}): RepoRow[] {
  const read = { pulls: [pull], pullCount: 1, issues: [issue], issueCount: 1, defaultBranchChecks: "SUCCESS" };
  return [{ key: "org/app", local: null, remote: { ...read, ...remote }, ...rest } as RepoRow];
}

describe("boardChanged", () => {
  it("tells when an issue or pull request opens, closes or is updated", () => {
    const later = "2026-12-02T00:00:00Z";
    expect(boardChanged(board(), board())).toBe(false);
    expect(boardChanged(board(), board({ issues: [{ ...issue, updatedAt: later }] }))).toBe(true);
    expect(boardChanged(board(), board({ pulls: [{ ...pull, updatedAt: later }] }))).toBe(true);
    expect(boardChanged(board(), board({ pulls: [], pullCount: 0 }))).toBe(true);
    // one closed and another opened, so the count is the same
    expect(boardChanged(board(), board({ issues: [{ ...issue, number: 3 }] }))).toBe(true);
  });

  it("tells when checks end, not when they start", () => {
    expect(boardChanged(board(), board({ pulls: [{ ...pull, checks: "FAILURE" }] }))).toBe(true);
    expect(boardChanged(board(), board({ defaultBranchChecks: "PENDING" }))).toBe(false);
    expect(boardChanged(board(), board({ defaultBranchChecks: null }))).toBe(false);
    expect(boardChanged(board({ defaultBranchChecks: "PENDING" }), board())).toBe(true);
  });

  it("leaves out local edits, repos just added and repos that could not be read", () => {
    const unread = board({ error: "not found", pulls: [], pullCount: 0 });
    expect(boardChanged(board(), board({}, { local: { path: "/app" } as RepoRow["local"] }))).toBe(false);
    expect(boardChanged([], board())).toBe(false);
    expect(boardChanged(board(), unread)).toBe(false);
    expect(boardChanged(unread, board())).toBe(false);
  });
});

it("puts the dot before the number of alerts in the title", () => {
  expect(tabTitle(false, 0)).toBe("redpaw");
  expect(tabTitle(false, 2)).toBe("(2) redpaw");
  expect(tabTitle(true, 0)).toBe("• redpaw");
  expect(tabTitle(true, 2)).toBe("• (2) redpaw");
});

describe("useTabMark", () => {
  const alert = { id: "a" } as Alert;
  const changed = board({ pulls: [], pullCount: 0 });
  let root: ReturnType<typeof createRoot>;
  let hidden = false;
  let focused = true;

  function Page({ rows, alerts }: { rows: RepoRow[] | null; alerts: Alert[] }): null {
    useTabMark(rows, alerts);
    return null;
  }
  const show = (rows: RepoRow[] | null, alerts: Alert[] = []) =>
    act(async () => root.render(createElement(Page, { rows, alerts })));
  const icon = () => document.querySelector('link[type="image/svg+xml"]')?.getAttribute("href");
  const marked = () => {
    const dot = document.title.startsWith("•");
    expect(icon()).toBe(dot ? "/favicon-tab-changed.svg" : "/favicon-tab.svg");
    return dot;
  };

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    hidden = false;
    focused = true;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    document.head.innerHTML =
      '<link rel="icon" href="/favicon.ico" /><link rel="icon" href="/favicon-tab.svg" type="image/svg+xml" />';
    root = createRoot(document.createElement("div"));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("marks the tab for a change while it is hidden, until it is shown again", async () => {
    await show(board());
    hidden = true;
    focused = false;
    await show(changed);
    expect(marked()).toBe(true);
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(marked()).toBe(true); // still hidden
    hidden = false;
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(marked()).toBe(false);
  });

  it("marks the tab while another window is in front, until the page has the focus", async () => {
    await show(board());
    focused = false;
    await show(changed);
    expect(marked()).toBe(true);
    focused = true;
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(marked()).toBe(false);
  });

  it("stays quiet while the user looks at the page and on the first read of the board", async () => {
    await show(board());
    await show(changed);
    expect(marked()).toBe(false);
    hidden = true;
    await show(null);
    await show(board());
    expect(marked()).toBe(false);
  });

  it("marks the tab for a new alert, not for cleared ones", async () => {
    const rows = board();
    await show(rows, [alert]);
    hidden = true;
    await show(rows, []);
    expect(marked()).toBe(false);
    await show(rows, [alert]);
    expect(document.title).toBe("• (1) redpaw");
    expect(marked()).toBe(true);
  });
});

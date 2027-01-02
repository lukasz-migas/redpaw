// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normaliseConfig } from "../src/server/config.ts";
import { buildRows, pinId } from "../src/shared/board.ts";
import type {
  IssueDetail,
  LocalRepo,
  PinState,
  PullDetail,
  RemoteRepo,
  RunDetail,
  Snapshot,
  WorktreeState,
} from "../src/shared/types.ts";
import { App } from "../src/web/App.tsx";
import { SettingsDialog } from "../src/web/components/SettingsDialog.tsx";
// App loads these on first use; loaded here, so that no test waits for it on a busy machine
import "../src/web/components/IssuePage.tsx";
import "../src/web/components/PullPage.tsx";
import "../src/web/components/RepoPage.tsx";
import "../src/web/components/RunPage.tsx";

// the board keeps a repo renamed on GitHub under its old name, from its clone or the settings
const renamed = { slug: "New/App", url: "https://github.com/New/App", defaultBranch: "main" } as RemoteRepo;
const remote = { "old/app": { ...renamed, pulls: [], pullCount: 0, issues: [], issueCount: 0 } };
const pin = (slug: string): PinState => ({
  pin: { id: pinId(slug, 1, "main"), slug, workflowId: 1, workflowName: `Tests of ${slug}`, branch: "main" },
  runs: [],
});
const snapshot: Snapshot = {
  viewer: "ann",
  local: [],
  remote,
  pins: [pin("Old/App"), pin("New/App"), pin("other/app")],
  inbox: [],
  inboxLeftOut: 0,
  inboxError: null,
  inboxSeen: {},
  githubError: null,
  localAt: null,
  remoteAt: null,
  pinsAt: null,
};
const config = normaliseConfig({
  remoteOnly: ["Old/App", "other/app"],
  groups: [{ name: "Stack", repos: ["old/app"] }],
  pins: snapshot.pins.map((state) => state.pin),
});

let client: QueryClient;
let root: ReturnType<typeof createRoot>;
let mount: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  mount = document.createElement("div");
  document.body.append(mount);
  root = createRoot(mount);
});

afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  client.clear();
  window.location.hash = "";
  vi.unstubAllGlobals();
});

const show = (child: ReactNode) => act(async () => root.render(createElement(QueryClientProvider, { client }, child)));

const button = (text: string) =>
  [...document.querySelectorAll("button")].find((element) => element.textContent?.trim() === text);

/** Show the whole app at `hash`, with the board's data in place and every other read unanswered. */
async function open(hash: string, board = snapshot, settings = config): Promise<void> {
  vi.stubGlobal("__APP_VERSION__", "0.0.0");
  vi.stubGlobal(
    "EventSource",
    class {
      addEventListener(): void {}
      close(): void {}
    },
  );
  vi.stubGlobal("fetch", () => new Promise(() => undefined));
  client.setQueryData(["session"], { local: true, paired: true, readOnly: false });
  client.setQueryData(["snapshot"], board);
  client.setQueryData(["config"], { ...settings, agentHandoff: true });
  window.location.hash = hash;
  await show(createElement(App));
}

it("removes a GitHub-only repo from the settings after it was renamed", async () => {
  const onSave = vi.fn();
  const rows = buildRows({ local: [], remote });
  const saved = { ...config, hidden: ["old/app"] };
  await show(createElement(SettingsDialog, { open: true, config: saved, rows, onClose: () => {}, onSave }));
  const remove = document.querySelector<HTMLButtonElement>('[role="dialog"] button[title^="Remove from the board"]');
  await act(async () => remove?.click());
  expect(onSave).toHaveBeenCalledExactlyOnceWith({ ...config, remoteOnly: ["other/app"], hidden: [] });
});

it("keeps workflows pinned under either name in the repo's group", async () => {
  await open("#/pins?group=Stack");
  expect(mount.textContent).toContain("Tests of Old/App");
  expect(mount.textContent).toContain("Tests of New/App");
  expect(mount.textContent).not.toContain("Tests of other/app");
});

it.each(["old/app", "new/app"])("opens the repo's page at %s", async (key) => {
  await open(`#/repo/${key}`);
  // the page's code loads on first use
  await vi.waitFor(async () => {
    await act(async () => undefined);
    expect(mount.querySelector("h1")?.textContent).toBe("New/App");
  });
  expect(mount.textContent).toContain("Not cloned on this machine");
});

it("shows a workflow pinned under the old name as pinned", async () => {
  const url = "https://github.com/New/App/actions/runs/3";
  const run = { id: 3, workflowId: 1, workflowName: "Tests", branch: "main", title: "Fix", status: "queued", url };
  client.setQueryData(["repo-runs", "new/app"], [run, { ...run, id: 4, workflowId: 2 }]);
  const board = { ...snapshot, pins: [pin("Old/App")] };
  await open("#/repo/old/app?tab=actions", board, { ...config, pins: board.pins.map((state) => state.pin) });
  await vi.waitFor(async () => {
    await act(async () => undefined);
    expect(mount.querySelectorAll('button[aria-label^="Pin"]')).toHaveLength(2);
  });
  expect(mount.querySelectorAll('button[aria-label="Pinned"]')).toHaveLength(1);
});

it("filters the attention list by a repo picked under its new name", async () => {
  const mine = { number: 7, title: "Add a feature", author: "ann", checks: "FAILURE", reviewRequested: [] };
  const repo = { ...remote["old/app"], pulls: [mine], pullCount: 1 } as unknown as RemoteRepo;
  await open("#/?repos=New/App", { ...snapshot, remote: { "old/app": repo } });
  expect(mount.textContent).toContain("Add a feature");
  await act(async () =>
    [...document.querySelectorAll("button")].find((item) => item.textContent?.includes("Repositories1"))?.click(),
  );
  const boxes = () => [...document.querySelectorAll<HTMLInputElement>('fieldset input[type="checkbox"]')];
  expect(boxes().map((box) => box.checked)).toEqual([true]);
  await act(async () => boxes()[0]?.click());
  expect(window.location.hash).not.toContain("repos=");
});

describe.each(["Old/App", "New/App"])("the pages of a cloned repo opened as %s", (slug) => {
  const path = "/repos/app";
  const worktree = { path, clone: path, isMain: true, branch: "main" } as WorktreeState;
  const clone = { path, name: "app", slug: "Old/App", origin: true, worktrees: [worktree] } as LocalRepo;
  const board = { ...snapshot, local: [clone] };
  const at = "2026-12-01T00:00:00Z";
  const about = { slug: "New/App", number: 7, author: "ann", body: "", createdAt: at, updatedAt: at, labels: [] };

  /** Wait for the page, whose code loads on first use, to show the button `text`. */
  const shows = (text: string) =>
    vi.waitFor(async () => {
      await act(async () => undefined);
      expect(button(text)).toBeDefined();
    });

  it("offers a worktree for a pull request", async () => {
    const pull = {
      ...about,
      title: "Add a feature",
      url: "https://github.com/New/App/pull/7",
      state: "OPEN",
      can: {},
      headRef: "feature",
      baseRef: "main",
      headSha: "abc",
      mergeable: "MERGEABLE",
      checkRuns: [],
      stackableOn: [],
      comments: [],
      reviews: [],
      threads: [],
      commits: [],
      forcePushes: [],
      files: [],
      mergeMethods: ["squash"],
      assignees: [],
      reviewers: [],
      closingIssues: [],
    } as unknown as PullDetail;
    client.setQueryData(["pull", slug.toLowerCase(), 7], pull);
    await open(`#/pull/${slug}/7`, board);
    await shows("Check out in new worktree");
  });

  it("offers to start work on an issue", async () => {
    const issue = {
      ...about,
      title: "Crash on start",
      url: "https://github.com/New/App/issues/7",
      state: "OPEN",
      assignees: [],
      timeline: [],
      linkedPulls: [],
      linkedBranches: [],
      can: {},
    } as unknown as IssueDetail;
    client.setQueryData(["issue", slug.toLowerCase(), 7], { issue });
    await open(`#/issue/${slug}/7`, board);
    await shows("Start work");
  });

  it("hands a failed run to an agent in the clone", async () => {
    const url = "https://github.com/New/App/actions/runs/3";
    const failed = { status: "completed", conclusion: "failure", url };
    const run = {
      slug: "New/App",
      workflowName: "CI",
      branch: "main",
      attempt: 1,
      run: { ...failed, id: 3, runNumber: 12, title: "Fix parser", event: "push", sha: "abc", updatedAt: at },
      jobs: [{ ...failed, id: 11, runId: 3, name: "Tests", steps: [] }],
    } as unknown as RunDetail;
    client.setQueryData(["run", slug.toLowerCase(), 3], run);
    await open(`#/run/${slug}/3`, board);
    await shows("Hand to agent");
    await act(async () => button("Hand to agent")?.click());
    const places = document.querySelectorAll<HTMLOptionElement>('[role="dialog"] option');
    expect([...places].map((place) => place.value)).toContain(path);
  });
});

// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRows } from "../src/shared/board.ts";
import type { LocalRepo, PinState, PullDetail, RemoteRepo, RunDetail, WorktreeState } from "../src/shared/types.ts";
import type { WorkflowDispatchPlan } from "../src/shared/workflowDispatch.ts";
import { PullQueueTab } from "../src/web/components/BoardTabs.tsx";
import { CiFailures } from "../src/web/components/CiFailures.tsx";
import { NewWorktreeDialog } from "../src/web/components/NewWorktreeDialog.tsx";
import { PullFollowUpDialog } from "../src/web/components/PullFollowUpDialog.tsx";
import { RunPage } from "../src/web/components/RunPage.tsx";
import { WorkflowDispatchDialog } from "../src/web/components/WorkflowDispatchDialog.tsx";

const slug = "org/app";
const remote = { slug, defaultBranch: "main" } as RemoteRepo;
const rows = buildRows({ local: [], remote: { [slug]: remote } });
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
  vi.unstubAllGlobals();
});

const show = (child: ReactNode) => act(async () => root.render(createElement(QueryClientProvider, { client }, child)));

function button(text: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll("button")].find((element) => element.textContent?.trim() === text);
}

function select(field: HTMLSelectElement, value: string): void {
  field.value = value;
  field.dispatchEvent(new Event("change", { bubbles: true }));
}

function failedRun(now: string): RunDetail {
  const runUrl = `https://github.com/${slug}/actions/runs/3`;
  return {
    slug,
    workflowName: "CI",
    branch: "main",
    attempt: 1,
    run: {
      id: 3,
      runNumber: 12,
      status: "completed",
      conclusion: "failure",
      title: "Fix parser",
      event: "push",
      sha: "abc1234",
      url: runUrl,
      createdAt: now,
      updatedAt: now,
    },
    jobs: [11, 12].map((id) => ({
      id,
      runId: 3,
      name: `Tests (${id})`,
      status: "completed",
      conclusion: "failure",
      url: `${runUrl}/job/${id}`,
      steps: [
        {
          number: 2,
          name: "Run tests",
          status: "completed",
          conclusion: "failure",
          startedAt: null,
          completedAt: null,
        },
      ],
    })),
  };
}

it("opens the selected failed job and follows failures after an explicit job rerun", async () => {
  const now = new Date().toISOString();
  const run = failedRun(now);
  const newJob = { ...run.jobs[0]!, id: 13, name: "Tests (13)" };
  client.setQueryData(["run", slug, 3], run);
  client.setQueryData(["config"], { summaryAi: { provider: "none" } });
  const submit = vi.fn();
  const logs = vi.fn();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/runs/rerun-job" && init?.method === "POST") {
      submit(JSON.parse(String(init.body)));
      return Response.json({ ok: true });
    }
    if (url.startsWith("/api/run?")) {
      return Response.json({
        ...run,
        attempt: 2,
        run: { ...run.run, status: "queued", conclusion: null },
        jobs: [{ ...newJob, status: "queued", conclusion: null }],
      });
    }
    if (url.startsWith("/api/job?")) {
      logs(url);
      return Response.json({ annotations: [], tests: [], steps: [], log: [] });
    }
    if (url.startsWith("/api/run/reports?")) return Response.json([]);
    if (url.startsWith("/api/run/compare?")) return Response.json({ tests: [] });
    return Response.json({});
  });
  await show(createElement(RunPage, { slug, runId: 3, now: Date.parse(now), failure: 12 }));
  expect(mount.querySelector("details[open]")?.textContent).toContain("Tests (12)");
  expect(mount.querySelector("button[aria-pressed=true]")?.textContent).toContain("Run tests");
  expect(logs).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("jobId=12"));
  await act(async () => button("Rerun job")?.click());
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain("Tests (12) in run #12 (Fix parser), attempt 1");
  expect(dialog?.textContent).toContain("GitHub will also rerun jobs that depend on this job");
  expect(submit).not.toHaveBeenCalled();
  const confirm = [...(dialog?.querySelectorAll("button") ?? [])].find((node) => node.textContent === "Rerun job");
  await act(async () => confirm?.click());
  expect(submit).toHaveBeenCalledExactlyOnceWith({ slug, runId: 3, jobId: 12, attempt: 1 });
  await act(async () => {
    await vi.waitFor(() => expect(client.getQueryData<RunDetail>(["run", slug, 3])?.attempt).toBe(2));
  });
  expect(mount.textContent).toContain("attempt 2");
  expect(mount.querySelector("details[open]")).toBeNull();
  await act(async () => {
    client.setQueryData(["run", slug, 3], { ...run, attempt: 2, jobs: [newJob] });
  });
  await show(createElement(RunPage, { slug, runId: 3, now: Date.parse(now), failure: 12 }));
  const detail = mount.querySelector<HTMLDetailsElement>("details[open]");
  expect(detail?.textContent ?? "").toContain("Tests (13)");
  expect(logs).toHaveBeenLastCalledWith(expect.stringContaining("jobId=13"));
  await act(async () => {
    if (!detail) return;
    detail.open = false;
    detail.dispatchEvent(new Event("toggle"));
  });
  await show(createElement(RunPage, { slug, runId: 3, now: Date.parse(now) + 1000, failure: 12 }));
  expect(mount.querySelector("details[open]")).toBeNull();
});

it("keeps run refresh available without showing rerun or cancel on read-only connections", async () => {
  const now = new Date().toISOString();
  const run = failedRun(now);
  client.setQueryData(["run", slug, 3], run);
  client.setQueryData(["config"], { summaryAi: { provider: "none" } });
  vi.stubGlobal("fetch", async (url: string) =>
    Response.json(url.startsWith("/api/job?") ? { annotations: [], tests: [], steps: [], log: [] } : []),
  );
  const page = createElement(RunPage, { slug, runId: 3, now: Date.parse(now), readOnly: true });
  await show(page);
  expect(button("Refresh run")).toBeDefined();
  expect(button("Rerun job")).toBeUndefined();
  expect(button("Rerun all jobs")).toBeUndefined();
  expect(button("Rerun failed jobs")).toBeUndefined();
  await act(async () => {
    client.setQueryData(["run", slug, 3], { ...run, run: { ...run.run, status: "queued" }, jobs: [] });
  });
  await show(createElement(RunPage, page.props));
  expect(button("Cancel run")).toBeUndefined();
});

function ciInbox(remoteAt: number, readAt: number, hasMore: boolean) {
  const cappedRows = buildRows({ local: [], remote: { [slug]: { ...remote, pulls: [], pullCount: 21 } } });
  const filters = { repos: [slug], state: "open", author: "@me", assignee: "", label: "", text: "" };
  client.setQueryData(["pulls-search", filters, "queue"], {
    pages: [{ items: [], total: hasMore ? 51 : 0, hasMore, incomplete: false, readAt }],
    pageParams: [1],
  });
  return createElement(CiFailures, {
    rows: cappedRows,
    pins: [],
    viewer: "alice",
    remoteAt: new Date(remoteAt).toISOString(),
  });
}

it("marks an empty CI inbox as partial while more authored PRs remain", async () => {
  const now = Date.now();
  await show(ciInbox(now, now, true));
  expect(button("Check more of your PRs")).toBeDefined();
  expect(mount.textContent).toContain("No failures found in the results checked so far.");
});

it("refreshes cached authored PR results that predate the board when opening CI failures", async () => {
  const now = Date.now();
  const fetch = vi.fn(async () =>
    Response.json({ items: [], total: 0, hasMore: false, incomplete: false, readAt: now }),
  );
  vi.stubGlobal("fetch", fetch);
  await show(ciInbox(now, now - 60_000, false));
  expect(fetch).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("/api/pulls/search?"), undefined);
  await show(null);
  await show(ciInbox(now, now, false));
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("lists the failure of a workflow pinned under either name of a repo renamed on GitHub", async () => {
  const now = new Date().toISOString();
  const { run } = failedRun(now);
  const pinned = (slug: string, id: number): PinState => ({
    pin: { id: slug, slug, workflowId: id, workflowName: `CI ${id}`, branch: "main" },
    runs: [{ ...run, id }],
  });
  const renamed = buildRows({
    local: [],
    remote: { "old/app": { ...remote, slug: "New/App", pulls: [], pullCount: 0 } },
  });
  const pins = [pinned("Old/App", 1), pinned("New/App", 2), pinned("other/app", 3)];
  await show(createElement(CiFailures, { rows: renamed, pins, viewer: null, remoteAt: now }));
  expect([...mount.querySelectorAll("li > div > a")].map((link) => link.textContent).sort()).toEqual(["CI 1", "CI 2"]);
});

it("lists a run once when its pin has the old name of a repo renamed on GitHub", async () => {
  const now = new Date().toISOString();
  const { run } = failedRun(now);
  const sha = "a".repeat(40);
  const failing = { ...remote, slug: "New/App", defaultBranchSha: sha, defaultBranchChecks: "FAILURE" } as RemoteRepo;
  const renamed = buildRows({ local: [], remote: { "old/app": { ...failing, pulls: [], pullCount: 0 } } });
  const url = "https://github.com/New/App/actions/runs/3";
  const pin = { id: "old", slug: "Old/App", workflowId: 1, workflowName: "CI", branch: "main" };
  client.setQueryData(["ci-failure-checks", `new/app@${sha}`], { checks: [{ name: "Tests", url }] });
  await show(
    createElement(CiFailures, { rows: renamed, pins: [{ pin, runs: [{ ...run, url }] }], viewer: null, remoteAt: now }),
  );
  expect(mount.querySelectorAll("li")).toHaveLength(1);
});

async function loadInputs(plan: WorkflowDispatchPlan, submit = vi.fn()) {
  client.setQueryData(["workflows", slug], {
    workflows: [{ id: 42, name: "Deploy", state: "active" }],
    branches: ["main"],
  });
  vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      submit(JSON.parse(String(init.body)));
      return Response.json({ runId: 3 });
    }
    return Response.json(plan);
  });
  await show(
    createElement(WorkflowDispatchDialog, { open: true, initial: { slug, workflowId: 42 }, rows, onClose: () => {} }),
  );
  await act(async () => button("Load inputs")?.click());
  await vi.waitFor(() => expect(button("Run workflow")).toBeDefined());
}

describe("workflow dispatch form", () => {
  it("requires a visible value when a required default environment is cleared", async () => {
    await loadInputs({
      name: "Deploy",
      sha: "head",
      inputs: [
        {
          name: "target",
          type: "environment",
          description: "",
          defaultValue: "production",
          options: ["production", "staging"],
          required: true,
        },
      ],
    });
    const environment = document.querySelector<HTMLSelectElement>("fieldset:last-of-type select")!;
    expect(environment.value).toBe("production");
    await act(async () => select(environment, ""));
    expect(environment.value).toBe("");
    expect(button("Run workflow")?.disabled).toBe(true);
    expect(environment.querySelector('option[value="production"]')?.textContent).toBe("production (default)");
    await act(async () => select(environment, "production"));
    expect(button("Run workflow")?.disabled).toBe(false);
  });

  it("shows and submits a multiline string without losing line breaks", async () => {
    const submit = vi.fn();
    const value = "service: app\nreplicas: 2\n";
    await loadInputs(
      {
        name: "Deploy",
        sha: "head",
        inputs: [
          { name: "settings", type: "string", description: "", defaultValue: value, options: [], required: true },
        ],
      },
      submit,
    );
    const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      "fieldset:last-of-type :is(input, textarea)",
    )!;
    expect(field.tagName).toBe("TEXTAREA");
    expect(field.value).toBe(value);
    await act(async () => button("Run workflow")?.click());
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ inputs: { settings: value } }));
  });
});

it("requires a new clone selection when the chosen worktree destination disappears", async () => {
  const first = "/repo/app";
  const second = "/other/app";
  const firstMain = { path: first, isMain: true, branch: "main" } as WorktreeState;
  const secondMain = { path: second, clone: second, isMain: true, branch: "main" } as WorktreeState;
  const local = { path: first, slug, worktrees: [firstMain, secondMain] } as LocalRepo;
  const pull = { slug, number: 7, headRef: "change", headSha: "head" };
  for (const path of [first, second]) client.setQueryData(["worktree-refs", path], { refs: [] });
  await show(createElement(NewWorktreeDialog, { local, pull, onClose: () => {} }));
  expect(button("Create worktree")?.disabled).toBe(false);
  const missing = { ...local, error: "Clone removed", worktrees: [secondMain] };
  await show(createElement(NewWorktreeDialog, { local: missing, pull, onClose: () => {} }));
  expect(button("Create worktree")?.disabled).toBe(true);
  await act(async () => select(document.querySelector("select")!, second));
  expect(button("Create worktree")?.disabled).toBe(false);
});

it("requires a new clone and preview when a follow-up destination disappears", async () => {
  const first = "/repo/app";
  const second = "/other/app";
  const secondMain = { path: second, clone: second, isMain: true, branch: "main" } as WorktreeState;
  const local = { path: first, slug, worktrees: [secondMain] } as LocalRepo;
  const pull = { slug, number: 7, baseRef: "main", headSha: "head" } as PullDetail;
  vi.stubGlobal("fetch", async () =>
    Response.json({ ref: "refs/heads/main", targetSha: "target", path: first, changes: [], confirmation: "preview" }),
  );
  const dialog = (local: LocalRepo) =>
    createElement(PullFollowUpDialog, { kind: "revert", local, pull, onClose: () => {} });
  const ready = () => button("Prepare in new worktree")?.disabled === false;
  await show(dialog(local));
  await act(async () => button("Preview change")?.click());
  await vi.waitFor(() => expect(ready()).toBe(true));
  await show(dialog({ ...local, error: "Clone removed" }));
  expect(ready()).toBe(false);
  expect(document.querySelector("select")?.value).toBe("");
  await act(async () => select(document.querySelector("select")!, second));
  expect(button("Preview change")?.disabled).toBe(false);
  expect(ready()).toBe(false);
});

it("searches the PR queue only in tracked repositories that can still be changed", async () => {
  const missing: LocalRepo = {
    path: "/repo/missing",
    name: "missing",
    slug: "org/missing",
    origin: true,
    lastCommit: null,
    worktrees: [],
  };
  const archived = { ...remote, slug: "org/archived", isArchived: true };
  const mixedRows = buildRows({ local: [missing], remote: { [slug]: remote, [archived.slug]: archived } });
  const search = vi.fn(async (_url: string) => Response.json({ items: [], total: 0 }));
  vi.stubGlobal("fetch", search);
  client.setQueryData(["snapshot"], { viewer: "ann" });
  await show(createElement(PullQueueTab, { rows: mixedRows, now: Date.now() }));
  await vi.waitFor(() => expect(search).toHaveBeenCalledTimes(2));
  for (const [url] of search.mock.calls) {
    expect(new URL(url, "https://redpaw.test").searchParams.getAll("repo")).toEqual([slug]);
  }
});

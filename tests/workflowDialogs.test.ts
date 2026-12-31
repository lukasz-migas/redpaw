// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRows } from "../src/shared/board.ts";
import type { LocalRepo, RemoteRepo, RunDetail, WorktreeState } from "../src/shared/types.ts";
import type { WorkflowDispatchPlan } from "../src/shared/workflowDispatch.ts";
import { PullQueueTab } from "../src/web/components/BoardTabs.tsx";
import { NewWorktreeDialog } from "../src/web/components/NewWorktreeDialog.tsx";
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

it("opens the selected failed job and refreshes the attempt after an explicit job rerun", async () => {
  const now = new Date().toISOString();
  const runUrl = `https://github.com/${slug}/actions/runs/3`;
  const run: RunDetail = {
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
      return Response.json({ ...run, attempt: 2, run: { ...run.run, status: "queued", conclusion: null }, jobs: [] });
    }
    if (url.startsWith("/api/job?")) {
      logs(url);
      return Response.json({ annotations: [], tests: [], steps: [], log: [] });
    }
    if (url.startsWith("/api/run/reports?")) return Response.json([]);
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

// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement, Fragment, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRows } from "../src/shared/board.ts";
import type { LocalRepo, PullPlan, ReleaseRepo, RemoteRepo, Snapshot, WorktreeState } from "../src/shared/types.ts";
import { DraftsDialog } from "../src/web/components/DraftsDialog.tsx";
import { IssueDialog } from "../src/web/components/IssueDialog.tsx";
import { NewPullDialog } from "../src/web/components/NewPullDialog.tsx";
import { ReleaseCard, RepoRelease } from "../src/web/components/ReleasesTab.tsx";
import { resolveDraft, useDraftEditorFocus } from "../src/web/draftResume.ts";
import { discardDraft, draftText, listDrafts } from "../src/web/drafts.ts";

const path = "/repos/app/feature:worktree";
const worktree = { path, branch: "feature/one", changed: 1, untracked: 0, conflicted: 0 } as WorktreeState;
const local = { path: "/repos/app", name: "app", slug: "org/app", worktrees: [worktree] } as LocalRepo;
const snapshot: Snapshot = {
  viewer: "ann",
  local: [local],
  remote: { "org/app": { slug: "org/app" } as RemoteRepo },
  pins: [],
  inbox: [],
  inboxLeftOut: 0,
  inboxError: null,
  inboxSeen: {},
  githubError: null,
  localAt: null,
  remoteAt: null,
  pinsAt: null,
};
const rows = buildRows(snapshot);
const now = Date.now();

let client: QueryClient;
let root: ReturnType<typeof createRoot>;
let mount: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false } } });
  client.setQueryDefaults(["config"], { staleTime: Infinity });
  client.setQueryData(["config"], { summaryAi: { provider: "none" } });
  mount = document.createElement("div");
  document.body.append(mount);
  root = createRoot(mount);
});

afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  client.clear();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("resolving a target", () => {
  it("finds the original worktree's commit form and keeps scoped batches scoped", async () => {
    const fetch = vi.fn(async () => Response.json([{ path: "src/app.ts" }]));
    vi.stubGlobal("fetch", fetch);
    expect(await resolveDraft({ kind: "commit", path }, rows, snapshot, client)).toEqual({
      kind: "page",
      href: "#/repo/org/app?tab=worktrees",
    });
    expect(fetch.mock.calls).toHaveLength(1);
    expect(await resolveDraft({ kind: "commit-many", path }, rows, snapshot, client)).toEqual({
      kind: "commit-many",
      path,
    });
    expect(await resolveDraft({ kind: "commit-many", path: null }, rows, snapshot, client)).toEqual({
      kind: "commit-many",
      path: null,
    });
  });

  it("checks the live source branch before reopening the new PR dialog", async () => {
    const fetch = vi.fn(async () => Response.json({ head: "feature/one", existing: null }));
    vi.stubGlobal("fetch", fetch);
    const target = { kind: "new-pull", path, branch: "feature/one" } as const;

    expect(await resolveDraft(target, rows, snapshot, client)).toEqual({
      kind: "new-pull",
      href: "#/repo/org/app?tab=worktrees&newPull=%2Frepos%2Fapp%2Ffeature%3Aworktree",
      branch: "feature/one",
    });
    expect(fetch).toHaveBeenCalledWith(
      "/api/pull/plan?path=%2Frepos%2Fapp%2Ffeature%3Aworktree&target=&base=",
      undefined,
    );
    fetch.mockImplementation(async () => Response.json({ head: "another-branch", existing: null }));
    expect(await resolveDraft(target, rows, snapshot, client)).toContain("source branch");
  });

  it("checks the release commit and refuses to move notes to a different one", async () => {
    const fetch = vi.fn(async () => Response.json([{ key: "org/app", sha: "abc1234", commitCount: 1 }]));
    vi.stubGlobal("fetch", fetch);
    expect(await resolveDraft({ kind: "release", repoKey: "org/app", sha: "abc1234" }, rows, snapshot, client)).toEqual(
      { kind: "release", href: "#/repo/org/app?tab=release", reportVersion: "0|null" },
    );
    expect(
      await resolveDraft({ kind: "release", repoKey: "org/app", sha: "abc1233" }, rows, snapshot, client),
    ).toContain("different commit");
  });

  it.each([
    ["abc1234", 0],
    ["def5678", 1],
  ] as const)("resumes prepared notes for the latest tag at branch head %s", async (sha, commitCount) => {
    vi.stubGlobal("fetch", async () => Response.json([{ ...release, tagSha: release.sha, sha, commitCount }]));
    expect(
      await resolveDraft({ kind: "release", repoKey: "org/app", sha: "abc1234" }, rows, snapshot, client),
    ).toMatchObject({ kind: "release", href: "#/repo/org/app?tab=release&releaseTag=v1.0.0" });
  });

  it("reopens an issue comment and PR edit, but cannot open a closed PR's composer", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      url.startsWith("/api/issue?")
        ? Response.json({ issue: { can: { comment: true } } })
        : Response.json({ state: "MERGED", can: { edit: true } }),
    );
    const target = { slug: "org/app", number: 7 };
    expect(await resolveDraft({ ...target, kind: "issue-comment" }, rows, snapshot, client)).toEqual({
      kind: "page",
      href: "#/issue/org/app/7",
    });
    expect(await resolveDraft({ ...target, kind: "pull-edit" }, rows, snapshot, client)).toEqual({
      kind: "page",
      href: "#/pull/org/app/7",
    });
    expect(await resolveDraft({ ...target, kind: "pull-comment" }, rows, snapshot, client)).toContain("closed");
  });

  it("finds the repo of a draft after it was renamed on GitHub", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ issue: { can: { comment: true } } }));
    const renamed = { ...snapshot, remote: { "org/app": { slug: "New/App" } as RemoteRepo } };
    const comment = (slug: string) =>
      resolveDraft({ kind: "issue-comment", slug, number: 7 }, buildRows(renamed), renamed, client);
    expect(await comment("New/App")).toEqual({ kind: "page", href: "#/issue/New/App/7" });
    expect(await comment("other/app")).toContain("no longer on the board");
  });
});

function select(option: HTMLSelectElement, value: string): void {
  option.value = value;
  option.dispatchEvent(new Event("change", { bubbles: true }));
}

const pullPlan: PullPlan = {
  slug: "org/app",
  targets: ["org/app", "upstream/app"],
  target: "org/app",
  head: "feature/one",
  remoteBranch: "feature/one",
  baseBranches: ["main", "maintenance"],
  base: "main",
  mergeBase: null,
  headSha: "abc1234",
  commits: [],
  moreCommits: false,
  files: [],
  template: null,
  needsPush: false,
  behind: 0,
  uncommitted: 0,
  existing: null,
  closes: null,
  stackPlan: null,
};

describe("resuming a new pull request", () => {
  it("requires a destination and only submits after its matching plan has loaded", async () => {
    const repoPlan = Promise.withResolvers<Response>();
    const branchPlan = Promise.withResolvers<Response>();
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") return Response.json({ slug: "upstream/app", number: 5, warnings: ["fixture"] });
      if (url.startsWith("/api/issue-options?")) return Response.json({ labels: [], assignees: [] });
      const params = new URLSearchParams(url.split("?")[1]);
      if (params.get("target") !== "upstream/app") return Response.json(pullPlan);
      return params.get("base") === "maintenance" ? branchPlan.promise : repoPlan.promise;
    });
    vi.stubGlobal("fetch", fetch);
    client.setQueryData(["pull-plan", path, "", ""], pullPlan);
    localStorage.setItem(`redpaw:draft:new-pull:${path}:${pullPlan.head}:title`, JSON.stringify("Resume this PR"));
    await act(async () =>
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(NewPullDialog, { path, resumeBranch: pullPlan.head, onClose: () => {} }),
        ),
      ),
    );
    const destination = document.querySelectorAll("select");
    const [repo, base] = destination;
    const editor = document.querySelector<HTMLInputElement>("input[data-draft-key]");
    if (!repo || !base || !editor) throw new Error("Missing PR form");
    const submit = button("Create pull request");
    expect(editor.value).toBe("Resume this PR");
    expect(repo.value).toBe("");
    expect(base.value).toBe("");
    expect(submit.disabled).toBe(true);

    await act(async () => select(repo, "upstream/app"));
    expect(repo.value).toBe("upstream/app");
    expect(base.disabled).toBe(true);
    expect(submit.disabled).toBe(true);
    await act(async () => repoPlan.resolve(Response.json({ ...pullPlan, target: "upstream/app" })));
    await vi.waitFor(() => expect(base.disabled).toBe(false));
    expect(submit.disabled).toBe(true);

    await act(async () => {
      select(base, "maintenance");
    });
    expect(base.value).toBe("maintenance");
    expect(submit.disabled).toBe(true);
    await act(async () =>
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })),
    );
    expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toEqual([]);

    await act(async () =>
      branchPlan.resolve(Response.json({ ...pullPlan, target: "upstream/app", base: "maintenance" })),
    );
    await vi.waitFor(() => expect(submit.disabled).toBe(false));
    await act(async () => submit.click());
    const create = fetch.mock.calls.find(([url]) => url === "/api/pull/create");
    expect(JSON.parse(String(create?.[1]?.body))).toMatchObject({
      target: "upstream/app",
      base: "maintenance",
      title: "Resume this PR",
    });
  });
});

describe("an AI draft of a new pull request", () => {
  it("is dropped when the base changed while it was written, and marked once it changes after", async () => {
    let written = Promise.withResolvers<Response>();
    const plan = {
      ...pullPlan,
      targets: ["org/app"],
      commits: [{ sha: "abc1234", shortSha: "abc1234", subject: "One" }],
    };
    vi.stubGlobal("fetch", async (url: string) => {
      if (url === "/api/pull/draft") return written.promise;
      if (url.startsWith("/api/issue-options?")) return Response.json({ labels: [], assignees: [] });
      const base = new URLSearchParams(url.split("?")[1]).get("base");
      return Response.json({ ...plan, base: base || "main" });
    });
    client.setQueryData(["config"], { summaryAi: { provider: "ollama" } });
    client.setQueryData(["pull-plan", path, "", ""], plan);
    await act(async () =>
      root.render(
        createElement(QueryClientProvider, { client }, createElement(NewPullDialog, { path, onClose: () => {} })),
      ),
    );
    const base = document.querySelector("select");
    const title = document.querySelector<HTMLInputElement>("input[data-draft-key]");
    const ai = document.querySelector<HTMLButtonElement>('button[aria-label^="Write the title"]');
    if (!base || !title || !ai) throw new Error("Missing PR form");
    const answer = () => Response.json({ title: "Written by AI", body: "Text", provider: "Test" });

    await vi.waitFor(() => expect(ai.disabled).toBe(false));
    await act(async () => ai.click());
    await act(async () => select(base, "maintenance"));
    await act(async () => written.resolve(answer()));
    await vi.waitFor(() => expect(ai.disabled).toBe(false));
    expect(title.value).toBe("One");

    written = Promise.withResolvers<Response>();
    await act(async () => ai.click());
    await act(async () => written.resolve(answer()));
    await vi.waitFor(() => expect(title.value).toBe("Written by AI"));
    expect(document.body.textContent).not.toContain("was written for");
    await act(async () => select(base, "main"));
    expect(document.body.textContent).toContain("was written for maintenance");
    expect(title.value).toBe("Written by AI");

    // opened again later, on the default branch
    await act(async () => root.unmount());
    root = createRoot(mount);
    await act(async () =>
      root.render(
        createElement(QueryClientProvider, { client }, createElement(NewPullDialog, { path, onClose: () => {} })),
      ),
    );
    expect(document.querySelector<HTMLInputElement>("input[data-draft-key]")?.value).toBe("Written by AI");
    expect(document.body.textContent).toContain("was written for maintenance");
    // it is part of the form's draft, not one of its texts, and goes with it
    const [saved, ...others] = listDrafts();
    expect(others).toEqual([]);
    expect(saved && draftText(saved)).toBe("Written by AI\n\nText");
    await act(async () => void (saved && discardDraft(saved)));
    expect(localStorage).toHaveLength(0);
  });
});

const release: ReleaseRepo = {
  key: "org/app",
  slug: "org/app",
  name: "app",
  packages: [],
  needs: [],
  neededBy: [],
  defaultBranch: "main",
  sha: "abc1234",
  fetchedAt: null,
  tag: "v1.0.0",
  tagDate: null,
  commits: [{ sha: "abc1234", subject: "Add a feature" }],
  commitCount: 1,
  checks: null,
  openPulls: 0,
  state: "ready",
  cycle: [],
  nextTag: "v1.1.0",
  mode: "manual",
  tagFilters: [],
};

it("opens release notes using the verified report and keeps the editor after a failed refresh", async () => {
  const fetch = vi.fn(async (url: string) => {
    if (url.startsWith("/api/releases/draft?")) {
      return Response.json(url.includes("&tag=") ? { release: null, tagSha: null } : []);
    }
    return Response.json([release]);
  });
  vi.stubGlobal("fetch", fetch);
  client.setQueryData(["snapshot"], snapshot);
  localStorage.setItem("redpaw:draft:release:org/app:abc1234:notes", JSON.stringify("Saved release notes"));
  const destination = await resolveDraft(
    { kind: "release", repoKey: "org/app", sha: "abc1234" },
    rows,
    snapshot,
    client,
  );
  if (typeof destination === "string" || destination.kind !== "release") throw new Error("No release destination");
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(RepoRelease, { repoKey: "org/app", now, verifiedVersion: destination.reportVersion }),
      ),
    ),
  );
  expect(fetch.mock.calls.filter(([url]) => url === "/api/releases")).toHaveLength(1);
  expect(document.querySelector("textarea")?.value).toBe("Saved release notes");
  fetch.mockImplementation(async () => Response.json({ error: "Clone temporarily unavailable" }, { status: 504 }));
  await act(async () => client.refetchQueries({ queryKey: ["releases"] }));
  await vi.waitFor(() => expect(document.body.textContent).toContain("Clone temporarily unavailable"));
  expect(fetch.mock.calls.filter(([url]) => url === "/api/releases")).toHaveLength(2);
  expect(document.querySelector("textarea")?.value).toBe("Saved release notes");
});

it("resumes GitHub notes after reopening the train and shows missing assets for a CI-owned draft", async () => {
  const saved = {
    id: 42,
    tag: "v1.1.0",
    draft: true,
    sha: "abc1234",
    url: "https://github.com/org/app/releases/tag/v1.1.0",
    notes: "Notes on GitHub",
    assets: ["app.zip"],
  };
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      saved.notes = JSON.parse(String(init.body)).notes;
      return Response.json({ ok: true });
    }
    return Response.json(url.includes("&tag=") ? { release: saved, tagSha: saved.sha } : [saved]);
  });
  vi.stubGlobal("fetch", fetch);
  client.setQueryData(["config"], {
    summaryAi: { provider: "none" },
    releaseAssets: { "org/app": ["app.zip", "App.dmg"] },
  });
  localStorage.setItem("redpaw:draft:release:org/app:abc1234:notes", JSON.stringify("Prepared elsewhere"));
  const renderCard = (repo: ReleaseRepo, defaultOpen: boolean) =>
    act(async () =>
      root.render(
        createElement(QueryClientProvider, { client }, createElement(ReleaseCard, { release: repo, now, defaultOpen })),
      ),
    );
  const afterTag = { ...release, commitCount: 0, tag: saved.tag, tagSha: saved.sha };
  await renderCard(afterTag, true);
  await vi.waitFor(() => {
    expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Release notes"]')?.value).toBe(
      saved.notes,
    );
  });
  expect(document.body.textContent).toContain("Attached assets: app.zip");
  expect(document.body.textContent).toContain("Missing assets: App.dmg");
  expect(document.querySelector(`a[href="${saved.url}"]`)?.textContent).toContain("Open draft on GitHub");
  expect(document.querySelector('a[title="abc1234"]')).toBeTruthy();
  expect(button("Save draft notes").disabled).toBe(true);
  await act(async () => button("Use prepared notes").click());
  await act(async () => button("Hide release details").click());
  await act(async () => button("Release details").click());
  await vi.waitFor(() => {
    expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Release notes"]')?.value).toBe(
      "Prepared elsewhere",
    );
  });
  await act(async () => button("Save draft notes").click());
  await vi.waitFor(() => expect(button("Save draft notes").disabled).toBe(true));
  const request = fetch.mock.calls.find(([, init]) => init?.method === "POST");
  expect(JSON.parse(String(request?.[1]?.body))).toEqual({
    key: "org/app",
    tag: saved.tag,
    sha: saved.sha,
    notes: "Prepared elsewhere",
    previous: { id: 42, notes: "Notes on GitHub" },
  });
  expect(listDrafts()).toEqual([]);

  await act(async () => root.render(null));
  await renderCard({ ...afterTag, mode: "ci-release" }, false);
  expect(document.querySelector(`a[href="${saved.url}"]`)?.textContent).toContain("Draft");
  await act(async () => button("Release details").click());
  await vi.waitFor(() => expect(document.body.textContent).toContain(saved.notes));
  expect(document.querySelector('textarea[aria-label="Release notes"]')).toBeNull();
  expect(document.body.textContent).not.toContain("Save draft notes");
  expect(document.body.textContent).not.toContain("Create GitHub draft");
});

it("does not fetch the clone after opening a draft from the recent release links", async () => {
  const older = { id: 43, tag: "v0.9.0", draft: true, url: "https://github.com/org/app/releases/tag/v0.9.0" };
  const fetch = vi.fn(async (url: string) =>
    url === "/api/releases/fetch" ? new Response('{"total":0}\n') : Response.json([older]),
  );
  vi.stubGlobal("fetch", fetch);
  await act(async () =>
    root.render(createElement(QueryClientProvider, { client }, createElement(ReleaseCard, { release, now }))),
  );
  const link = await vi.waitFor(() => {
    const result = document.querySelector<HTMLAnchorElement>(`a[href="${older.url}"]`);
    expect(result).not.toBeNull();
    return result;
  });
  link?.addEventListener("click", (event) => event.preventDefault());
  await act(async () => link?.click());
  await act(async () => window.dispatchEvent(new Event("focus")));
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(fetch.mock.calls.filter(([url]) => url === "/api/releases/fetch")).toHaveLength(0);
});

it("keeps expected asset filenames read-only while saving and clears the saved indicator on edits", async () => {
  const reply = Promise.withResolvers<Response>();
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "/api/config") return reply.promise;
    return Response.json(url.includes("&tag=") ? { release: null, tagSha: null } : []);
  });
  await act(async () =>
    root.render(
      createElement(QueryClientProvider, { client }, createElement(ReleaseCard, { release, now, defaultOpen: true })),
    ),
  );
  function filenames() {
    const field = document.querySelector<HTMLTextAreaElement>('textarea[name="names"]');
    if (!field) throw new Error("Expected filenames editor missing");
    return field;
  }
  filenames().value = "app.zip";
  await act(async () => button("Save expected filenames").click());
  await vi.waitFor(() => expect(filenames().readOnly).toBe(true));
  await act(async () =>
    reply.resolve(Response.json({ summaryAi: { provider: "none" }, releaseAssets: { "org/app": ["app.zip"] } })),
  );
  await vi.waitFor(() => expect(document.querySelector('form [role="status"]')?.textContent).toBe("Saved"));
  await act(async () => {
    filenames().value = "app.zip\napp.dmg";
    filenames().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await vi.waitFor(() => expect(document.querySelector('form [role="status"]')).toBeNull());
});

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  if (!found) throw new Error(`No button labeled ${label}`);
  return found;
}

function Harness() {
  const [view, setView] = useState("drafts");
  const [resume, setResume] = useState<{ field: string; href: string } | null>(null);
  useDraftEditorFocus(resume);
  return createElement(
    Fragment,
    null,
    createElement(IssueDialog, { open: view === "issue", initialKey: null, rows, onClose: () => setView("drafts") }),
    view === "drafts" &&
      createElement(DraftsDialog, {
        open: true,
        rows,
        snapshot,
        now,
        onClose: () => setView("closed"),
        onResume: (_, field) => {
          setResume({ field, href: location.hash });
          setView("issue");
        },
      }),
    createElement("button", { type: "button", onClick: () => setView("issue") }, "Open issue form"),
  );
}

async function render() {
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(Harness))));
}

describe("the Drafts dialog", () => {
  it("keeps active issue text across tab writes and discards, and reloads when resumed", async () => {
    const key = "redpaw:draft:new-issue:title";
    localStorage.setItem(key, JSON.stringify("Original text"));
    await render();
    await act(async () => button("Resume").click());
    const editor = () => document.querySelector<HTMLInputElement>('[data-draft-key="new-issue:title"]');
    const repo = document.querySelector("select");
    if (!repo) throw new Error("Missing issue repository selector");
    vi.stubGlobal("fetch", async () => Response.json({ labels: [], assignees: [] }));
    await act(async () => select(repo, "org/app"));

    const changeFromAnotherTab = (newValue: string | null) => {
      if (newValue === null) localStorage.removeItem(key);
      else localStorage.setItem(key, newValue);
      window.dispatchEvent(new StorageEvent("storage", { storageArea: localStorage, key, newValue }));
    };
    await act(async () => changeFromAnotherTab(JSON.stringify("Another tab’s text")));
    expect(repo.value).toBe("org/app");
    expect(editor()?.value).toBe("Original text");
    await act(async () => changeFromAnotherTab(null));
    expect(editor()?.value).toBe("Original text");

    await act(async () => button("Cancel").click());
    await act(async () => changeFromAnotherTab(JSON.stringify("Updated draft in storage")));
    await act(async () => button("Resume").click());
    expect(editor()?.value).toBe("Updated draft in storage");
    expect(document.querySelector("select")?.value).toBe("");
  });

  it("reopens a new issue at its saved editor and leaves the repository unselected", async () => {
    localStorage.setItem("redpaw:draft:new-issue:body", JSON.stringify("Half written issue"));
    await render();
    await act(async () => button("Resume").click());
    const editor = document.querySelector<HTMLTextAreaElement>("textarea");
    expect(editor?.value).toBe("Half written issue");
    expect(document.querySelector("select")?.value).toBe("");
    await vi.waitFor(() => expect(document.activeElement).toBe(editor));
  });

  describe("for a repo renamed on GitHub since", () => {
    const old = "redpaw:draft:issue:old/app#7:comment";
    const moved = "redpaw:draft:issue:new/app#7:comment";
    const onResume = vi.fn();
    const open = async () => {
      onResume.mockReset();
      vi.stubGlobal("fetch", async () => Response.json({ issue: { can: { comment: true } } }));
      const renamed = { ...snapshot, local: [], remote: { "old/app": { slug: "New/App" } as RemoteRepo } };
      const props = { open: true, rows: buildRows(renamed), snapshot: renamed, now, onClose: () => {}, onResume };
      const dialog = createElement(DraftsDialog, props);
      await act(async () => root.render(createElement(QueryClientProvider, { client }, dialog)));
      const resume = document.querySelector<HTMLButtonElement>('[aria-label="Resume issue comment for old/app #7"]');
      await act(async () => resume?.click());
    };

    it("moves the draft to the form under the new name", async () => {
      localStorage.setItem(old, JSON.stringify("Half written"));
      await open();
      expect(onResume).toHaveBeenCalledExactlyOnceWith(expect.anything(), "issue:new/app#7:comment");
      expect([localStorage.getItem(old), localStorage.getItem(moved)]).toEqual([null, JSON.stringify("Half written")]);
    });

    it("keeps both drafts when the new name has one of its own", async () => {
      localStorage.setItem(old, JSON.stringify({ draft: "Older", savedAt: now - 1000 }));
      localStorage.setItem(moved, JSON.stringify({ draft: "Newer", savedAt: now }));
      await open();
      expect(onResume).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain("already has a draft under the new name");
      expect(button("Copy text")).toBeDefined();
      expect(listDrafts().map((draft) => draftText(draft))).toEqual(["Newer", "Older"]);
    });
  });

  it("discards a draft even when its original form is still mounted", async () => {
    localStorage.setItem("redpaw:draft:new-issue:title", JSON.stringify("Discard this"));
    await render();
    await act(async () => button("Discard").click());
    expect(document.body.textContent).toContain("No saved drafts.");
    expect(localStorage.getItem("redpaw:draft:new-issue:title")).toBeNull();
    await act(async () => button("Close").click());
    await act(async () => button("Open issue form").click());
    expect(document.querySelector<HTMLInputElement>('[data-draft-key="new-issue:title"]')?.value).toBe("");
  });

  it("explains a missing worktree and offers a local copy of its text", async () => {
    localStorage.setItem("redpaw:draft:commit:/removed:title", JSON.stringify("Recover this"));
    const clipboard = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("Denied"));
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await render();
    expect(document.body.textContent).toContain("This worktree is no longer on the board.");
    expect(document.body.textContent).not.toContain("Resume");
    await act(async () => button("Copy text").click());
    expect(clipboard).toHaveBeenCalledWith("Recover this");
    expect(document.querySelector<HTMLTextAreaElement>('[aria-label="Draft text"]')?.value).toBe("Recover this");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("stacking a new pull request", () => {
  it("is asked for with a tick, shown before it is created, and dropped with the base it was for", async () => {
    const under = [{ number: 7, title: "Below", state: "OPEN" as const, isDraft: false }];
    const plan = { ...pullPlan, targets: ["org/app"] };
    const stackPlan = { under, base: "main", joins: null, added: [7], blocked: null };
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") return Response.json({ slug: "org/app", number: 9, warnings: ["fixture"] });
      if (url.startsWith("/api/issue-options?")) return Response.json({ labels: [], assignees: [] });
      const base = new URLSearchParams(url.split("?")[1]).get("base");
      return Response.json(base === "maintenance" ? { ...plan, base, stackPlan } : plan);
    });
    vi.stubGlobal("fetch", fetch);
    client.setQueryData(["pull-plan", path, "", ""], plan);
    await act(async () =>
      root.render(
        createElement(QueryClientProvider, { client }, createElement(NewPullDialog, { path, onClose: () => {} })),
      ),
    );
    const base = document.querySelector("select");
    if (!base) throw new Error("Missing PR form");
    const tick = () =>
      [...document.querySelectorAll("label")]
        .find((label) => label.textContent === "Stack on #7 on GitHub")
        ?.querySelector("input");
    expect(tick()).toBeUndefined();
    await act(async () => select(base, "maintenance"));
    await vi.waitFor(() => expect(tick()?.checked).toBe(false));
    await act(async () => tick()?.click());
    expect(document.body.textContent).toContain("GitHub makes a new stack of 2 pull requests.");

    await act(async () => select(base, "main"));
    await vi.waitFor(() => expect(tick()).toBeUndefined());
    await act(async () => select(base, "maintenance"));
    await vi.waitFor(() => expect(tick()?.checked).toBe(false));
    await act(async () => tick()?.click());
    await act(async () => button("Create pull request").click());
    const create = fetch.mock.calls.find(([url]) => url === "/api/pull/create");
    expect(JSON.parse(String(create?.[1]?.body))).toMatchObject({ base: "maintenance", stackOn: [7] });
  });
});

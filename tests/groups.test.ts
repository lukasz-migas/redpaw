import { afterEach, describe, expect, it, vi } from "vitest";
import type { RepoRow } from "../src/shared/board.ts";
import {
  activityInGroup,
  activityKey,
  findGroup,
  groupNameProblem,
  groupRows,
  groupsOf,
  inGroup,
  ownerEntry,
  ownerEntryFor,
  replaceGroup,
  withMember,
} from "../src/shared/groups.ts";
import type { RemoteRepo, RepoGroup } from "../src/shared/types.ts";
import { groupItems } from "../src/web/components/CommandPalette.tsx";
import { NO_GROUP, sectionsOf } from "../src/web/components/RepoTable.tsx";
import {
  boardHref,
  currentGroup,
  followGroup,
  groupHref,
  groupOf,
  lastTabHref,
  rememberTab,
  searchHref,
} from "../src/web/route.ts";

const stack: RepoGroup = { name: "Imaging stack", repos: ["org/app", "acme/*", "/code/local-tool"] };
const tools: RepoGroup = { name: "Tools", repos: ["org/cli"] };

function row(key: string): RepoRow {
  const [owner = "local", name = key] = key.startsWith("/") ? ["local", key.split("/").at(-1)] : key.split("/");
  return { key, owner, name, local: null, remote: null };
}

describe("repo group membership", () => {
  it("takes repos by key and every repo of an owner entry, but no path through an owner", () => {
    expect(inGroup(stack, "org/app")).toBe(true);
    expect(inGroup(stack, "org/other")).toBe(false);
    expect(inGroup(stack, "acme/anything")).toBe(true);
    expect(inGroup(stack, "/code/local-tool")).toBe(true);
    expect(inGroup(stack, "/acme/x")).toBe(false);
    expect(ownerEntryFor(stack, "acme/lib")).toBe("acme/*");
    expect(ownerEntryFor(stack, "org/app")).toBeNull();
    expect(ownerEntry("Acme")).toBe("acme/*");
  });

  it("finds a group by its exact name and narrows rows to it", () => {
    expect(findGroup([stack, tools], "Tools")).toBe(tools);
    expect(findGroup([stack, tools], "tools")).toBeNull();
    expect(findGroup([stack, tools], undefined)).toBeNull();
    const rows = ["acme/lib", "org/app", "org/cli", "/code/local-tool"].map(row);
    expect(groupRows(rows, stack).map((r) => r.key)).toEqual(["acme/lib", "org/app", "/code/local-tool"]);
    expect(groupRows(rows, null)).toBe(rows);
    expect(groupsOf([stack, tools], "org/cli")).toEqual([tools]);
  });

  it("names or drops one repo, keeping the order of the rest and any owner entry", () => {
    expect(withMember(tools, "org/new", true).repos).toEqual(["org/cli", "org/new"]);
    expect(withMember(tools, "org/cli", true).repos).toEqual(["org/cli"]);
    expect(withMember(stack, "acme/lib", false).repos).toEqual(stack.repos);
    expect(withMember(stack, "org/app", false).repos).toEqual(["acme/*", "/code/local-tool"]);
  });

  it("replaces or removes a group by name", () => {
    const renamed = { ...tools, name: "CLI" };
    expect(replaceGroup([stack, tools], "Tools", renamed)).toEqual([stack, renamed]);
    expect(replaceGroup([stack, tools], "Imaging stack", null)).toEqual([tools]);
  });

  it("refuses empty, long and taken names, but lets a group keep its own", () => {
    const groups = [stack, tools];
    expect(groupNameProblem(groups, "  ")).toBe("Give the group a name");
    expect(groupNameProblem(groups, "x".repeat(41))).toBe("At most 40 characters");
    expect(groupNameProblem(groups, " tools ")).toBe("A group has that name");
    expect(groupNameProblem(groups, "TOOLS", "Tools")).toBeNull();
    expect(groupNameProblem(groups, "Work")).toBeNull();
  });

  it("puts a commit in its clone's group and other activity in its repo's", () => {
    const commit = { key: "/code/local-tool", repo: "local-tool" };
    const review = { key: null, repo: "Org/App" };
    const elsewhere = { key: null, repo: "someone/else" };
    expect(activityKey(review)).toBe("org/app");
    expect(activityInGroup([commit, review, elsewhere], stack)).toEqual([commit, review]);
    expect(activityInGroup([elsewhere], null)).toEqual([elsewhere]);
    const renamed = { "org/app": { slug: "New/App" } as RemoteRepo };
    const moved = { ...review, repo: "New/App" };
    expect(activityInGroup([moved], stack)).toEqual([]);
    expect(activityInGroup([moved], stack, renamed)).toEqual([moved]);
  });
});

describe("repo table sections", () => {
  const rows = ["acme/lib", "org/app", "org/cli", "zed/x"].map(row);

  it("splits by owner when there are no groups", () => {
    expect(sectionsOf(rows, []).map((section) => [section.title, section.rows.length])).toEqual([
      ["acme", 1],
      ["org", 2],
      ["zed", 1],
    ]);
  });

  it("splits by group, a repo in each of its groups, then the repos in none, leaving out empty groups", () => {
    const empty = { name: "Empty", repos: ["gone/repo"] };
    const both = { name: "Both", repos: ["org/app", "org/cli"] };
    const sections = sectionsOf(rows, [stack, empty, both]);
    expect(sections.map((section) => [section.title, section.rows.map((r) => r.key)])).toEqual([
      ["Imaging stack", ["acme/lib", "org/app"]],
      ["Both", ["org/app", "org/cli"]],
      [NO_GROUP, ["zed/x"]],
    ]);
  });
});

describe("repo groups in the palette", () => {
  it("offers every other group, all repos while a group is shown, and the settings", () => {
    const titles = (current: string | null) => groupItems([stack, tools], current).map((item) => item.title);
    expect(titles(null)).toEqual(["Show group Imaging stack", "Show group Tools", "Edit repository groups"]);
    expect(titles("Tools")).toEqual(["Show all repositories", "Show group Imaging stack", "Edit repository groups"]);
    expect(groupItems([], null).map((item) => item.title)).toEqual(["Create a repository group"]);
    expect(groupItems([tools], "Tools")[0]?.command).toEqual({ type: "group", name: null });
  });
});

describe("the repo group in the address", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads the group of a board address", () => {
    expect(groupOf("#/issues?q=x&group=Imaging+stack")).toBe("Imaging stack");
    expect(groupOf("#/issues?group=")).toBeUndefined();
    expect(groupOf("#/")).toBeUndefined();
  });

  it("carries the group shown to every tab, keeping each tab's own filters", () => {
    vi.stubGlobal("window", { location: { hash: "#/issues?q=crash&group=Old" } });
    rememberTab("issues");
    window.location.hash = "#/releases?group=Imaging+stack";
    expect(currentGroup()).toBe("Imaging stack");
    expect(lastTabHref("issues")).toBe("#/issues?q=crash&group=Imaging+stack");
    expect(lastTabHref("pins")).toBe("#/pins?group=Imaging+stack");
    window.location.hash = "#/releases";
    expect(lastTabHref("issues")).toBe("#/issues?q=crash");
  });

  it("keeps the board's group while a page is open, and picking one there leads to the board", () => {
    vi.stubGlobal("window", { location: { hash: "#/local?group=Tools" } });
    rememberTab("local");
    window.location.hash = "#/repo/org/app?tab=commits";
    expect(currentGroup()).toBe("Tools");
    expect(groupHref("Imaging stack")).toBe("#/local?group=Imaging+stack");
    expect(groupHref(undefined)).toBe("#/local");
  });

  it("follows a renamed or deleted group in the board's remembered address while a page is open", () => {
    vi.stubGlobal("window", { location: { hash: "#/local?sort=name&group=Tools" } });
    rememberTab("local");
    window.location.hash = "#/repo/org/app";
    followGroup("Other", "Else");
    expect(currentGroup()).toBe("Tools");
    followGroup("Tools", "CLI");
    expect(currentGroup()).toBe("CLI");
    expect(boardHref()).toBe("#/local?sort=name&group=CLI");
    followGroup("CLI", undefined);
    expect(boardHref()).toBe("#/local?sort=name");
    expect(window.location.hash).toBe("#/repo/org/app");
  });

  it("follows a renamed group in the address of the board when it is shown", () => {
    const replaceState = vi.fn((_state: unknown, _title: string, href: string) => {
      window.location.hash = href;
    });
    vi.stubGlobal("window", {
      location: { hash: "#/issues?group=Tools" },
      history: { state: null, replaceState },
      dispatchEvent: vi.fn(),
    });
    vi.stubGlobal("HashChangeEvent", class extends Event {});
    rememberTab("issues");
    followGroup("Tools", "CLI");
    expect(window.location.hash).toBe("#/issues?group=CLI");
    expect(replaceState).toHaveBeenCalledOnce();
  });

  it("keeps a group in a link to a repo's issues only when given one", () => {
    expect(searchHref("issues", "org/app")).toBe("#/issues?repo=org%2Fapp");
    expect(searchHref("pulls", "org/app", "Tools")).toBe("#/pulls?repo=org%2Fapp&group=Tools");
  });
});

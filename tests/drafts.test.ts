import { createElement, useState } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DRAFT_MAX_AGE,
  discardDraft,
  draftText,
  forgetOldDrafts,
  forgetWorktreeDrafts,
  isText,
  listDrafts,
  useDraft,
  worktreeDraftKey,
} from "../src/web/drafts.ts";

const PREFIX = "redpaw:draft:";
let stored: Map<string, string>;

beforeEach(() => {
  stored = new Map();
  vi.stubGlobal("localStorage", {
    get length() {
      return stored.size;
    },
    key: (index: number) => [...stored.keys()][index] ?? null,
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const keep = (key: string, draft: unknown, savedAt?: number) =>
  stored.set(PREFIX + key, JSON.stringify(savedAt === undefined ? draft : { draft, savedAt }));

/** What `useDraft` gives on first render, as "value|savedAt" or "value|-" when not restored. */
function shown(key: string): string {
  function Probe() {
    const [value, , restored] = useDraft(key, isText);
    return createElement("span", null, `${value}|${restored ? String(restored.savedAt) : "-"}`);
  }
  return renderToString(createElement(Probe)).replace(/<\/?span>/g, "");
}

describe("useDraft", () => {
  it("reads a draft back with when it was saved, and one stored before times were kept", () => {
    keep("a", "With a time", 1000);
    keep("b", "Without a time");
    keep("c", 42); // not text: ignored
    expect(shown("a")).toBe("With a time|1000");
    expect(shown("b")).toBe("Without a time|null");
    expect(shown("c")).toBe("null|-");
    expect(shown("missing")).toBe("null|-");
  });

  it("shows the draft of the new key when the key changes", () => {
    keep("first", "First draft", 1);
    keep("second", "Second draft", 2);
    function Switching() {
      const [key, setKey] = useState("first");
      const [value, , restored] = useDraft(key, isText);
      // a change of key while mounted, as when the form is shown for another worktree
      if (key === "first") setKey("second");
      return createElement("span", null, `${key}:${value}:${restored?.savedAt}`);
    }
    expect(renderToString(createElement(Switching))).toBe("<span>second:Second draft:2</span>");
  });
});

describe("forgetOldDrafts", () => {
  it("forgets drafts older than the limit and unreadable ones, and dates those without a time", () => {
    const now = 100 * 86_400_000;
    keep("old", "Old", now - DRAFT_MAX_AGE - 1);
    keep("recent", "Recent", now - 1000);
    keep("undated", "Undated");
    stored.set(`${PREFIX}broken`, "{not json");
    stored.set("redpaw:theme", "dark"); // not a draft
    forgetOldDrafts(now);
    expect([...stored.keys()].sort()).toEqual([`${PREFIX}recent`, `${PREFIX}undated`, "redpaw:theme"]);
    expect(JSON.parse(stored.get(`${PREFIX}undated`) ?? "")).toEqual({ draft: "Undated", savedAt: now, undated: true });
    expect(shown("undated")).toBe("Undated|null");
  });
});

describe("listDrafts", () => {
  it("groups saved form fields and keeps unrelated editors on the same target separate", () => {
    keep("issue:org/app#3:body", { text: "New description", was: "Old description" }, 40);
    keep("issue:org/app#3:title", { text: "New title", was: "Old title" }, 10);
    keep("issue:org/app#3:comment", "Unsent comment", 45);
    keep("pull:org/app#4:comment", "Unsent review", 20);
    keep("pull:org/app#4:title", { text: "Untouched", was: "Untouched" }, 30);
    keep("new-pull:C:\\repo:topic/one:body", "", 15);
    keep("new-issue:title", "Before timestamps");
    keep("commit:/r/app:description/title:title", "Commit title", 7);
    keep("commit-many:/r/app:title", "Worktree's batch", 4);
    keep("commit-many:body", "Batch notes", 3);
    keep("release:/r/one:two:abc1234:notes", "Release notes", 2);

    const drafts = listDrafts(100);
    expect(drafts.map(({ target, savedAt }) => [target, savedAt])).toEqual([
      [{ kind: "issue-comment", slug: "org/app", number: 3 }, 45],
      [{ kind: "issue-edit", slug: "org/app", number: 3 }, 40],
      [{ kind: "pull-comment", slug: "org/app", number: 4 }, 20],
      [{ kind: "new-pull", path: "C:\\repo", branch: "topic/one" }, 15],
      [{ kind: "commit", path: "/r/app:description/title" }, 7],
      [{ kind: "commit-many", path: "/r/app" }, 4],
      [{ kind: "commit-many", path: null }, 3],
      [{ kind: "release", repoKey: "/r/one:two", sha: "abc1234" }, 2],
      [{ kind: "new-issue" }, null],
    ]);
    const edit = drafts.find(({ target }) => target.kind === "issue-edit");
    expect(edit && draftText(edit, 100)).toBe("New title\n\nNew description");
    const empty = drafts.find(({ target }) => target.kind === "new-pull");
    expect(empty && draftText(empty, 100)).toBe("");
  });

  it("handles legacy, malformed, expired and unrelated entries without losing recoverable text", () => {
    const now = DRAFT_MAX_AGE * 2;
    keep("new-issue", "From an older key");
    keep("new-issue:title", "With a recognized key");
    keep("pull:org/app#1:comment", "Expired", now - DRAFT_MAX_AGE - 1);
    keep("pull:org/app#2:comment", 42, now);
    stored.set(`${PREFIX}broken`, "{not json");
    stored.set("redpaw:theme", JSON.stringify("dark"));
    forgetOldDrafts(now);

    const drafts = listDrafts(now);
    expect(drafts.map(({ savedAt }) => savedAt)).toEqual([null, null]);
    expect(drafts.map((draft) => draftText(draft, now)).sort()).toEqual(["From an older key", "With a recognized key"]);
    expect(listDrafts(now + DRAFT_MAX_AGE + 1)).toEqual([]);
  });

  it("discards the selected form while preserving nearby paths, forms and settings", () => {
    keep("commit:/r/app:title", "Title");
    keep("commit:/r/app:body", "Body");
    keep("commit:/r/app:extra:title", "Other worktree");
    keep("commit-many:/r/app:body", "Other form");
    const draft = listDrafts().find(({ id }) => id === "commit:/r/app");
    expect(draft && discardDraft(draft)).toBe(true);
    expect(shown("commit:/r/app:title")).toBe("null|-");
    expect([...stored.keys()]).toEqual([`${PREFIX}commit:/r/app:extra:title`, `${PREFIX}commit-many:/r/app:body`]);
  });
});

describe("forgetWorktreeDrafts", () => {
  beforeEach(() => {
    keep(`${worktreeDraftKey("commit", "/r/app")}:title`, "Fix", 1);
    keep(`${worktreeDraftKey("commit-many", "/r/app")}:title`, "Bump", 1);
    keep(`${worktreeDraftKey("new-pull", "/r/app")}:feature:body`, "Adds it", 1);
    keep(`${worktreeDraftKey("commit", "/r/app-2")}:title`, "Other worktree", 1);
    keep("pull:org/app#5:comment", "Not a worktree's", 1);
  });

  it("forgets every draft of the worktree, and only of that worktree", () => {
    forgetWorktreeDrafts("/r/app");
    expect([...stored.keys()].sort()).toEqual([`${PREFIX}commit:/r/app-2:title`, `${PREFIX}pull:org/app#5:comment`]);
  });

  it("forgets only the forms named", () => {
    forgetWorktreeDrafts("/r/app", ["commit"]);
    expect(stored.has(`${PREFIX}commit:/r/app:title`)).toBe(false);
    expect(stored.has(`${PREFIX}commit-many:/r/app:title`)).toBe(true);
    expect(stored.has(`${PREFIX}new-pull:/r/app:feature:body`)).toBe(true);
  });
});

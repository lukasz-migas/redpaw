import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { parsePatchFiles } from "@pierre/diffs";
import { filePatch, parsePatch, patchSides } from "../src/shared/diff.ts";
import type { PullDetail } from "../src/shared/types.ts";
import { Markdown, MarkdownRepo } from "../src/web/components/Markdown.tsx";
import { PullPage } from "../src/web/components/PullPage.tsx";
import { parseRoute, pullHref } from "../src/web/route.ts";

describe("parsePatch", () => {
  it("numbers both sides across hunks and skips the no-newline marker", () => {
    const lines = parsePatch(
      ["@@ -3,3 +3,4 @@ function a() {", " keep", "-old", "+new", "+extra", " tail", "@@ -20 +21 @@", "-x", "\\ No newline at end of file", "+y"].join("\n"),
    );
    expect(lines.map((line) => [line.kind, line.oldLine, line.newLine, line.text])).toEqual([
      ["hunk", null, null, "@@ -3,3 +3,4 @@ function a() {"],
      ["context", 3, 3, "keep"],
      ["del", 4, null, "old"],
      ["add", null, 4, "new"],
      ["add", null, 5, "extra"],
      ["context", 5, 6, "tail"],
      ["hunk", null, null, "@@ -20 +21 @@"],
      ["del", 20, null, "x"],
      ["add", null, 21, "y"],
    ]);
  });

  it("keeps lines whose content starts with a marker character", () => {
    expect(parsePatch("@@ -1 +1 @@\n--- a\n+++ b").map((line) => [line.kind, line.text])).toEqual([
      ["hunk", "@@ -1 +1 @@"],
      ["del", "-- a"],
      ["add", "++ b"],
    ]);
  });
});

describe("filePatch", () => {
  const hunks = "@@ -1,2 +1,3 @@\n first\n-second\n+second changed\n+third";
  /** What the diff viewer makes of the patch: name, kind of change and number of hunks. */
  const parsed = (file: Parameters<typeof filePatch>[0]) =>
    parsePatchFiles(filePatch(file) ?? "")
      .flatMap((patch) => patch.files)
      .map((found) => [found.name, found.type, found.hunks.length]);

  it("gives GitHub's bare hunks a header the diff viewer reads as one file", () => {
    // the viewer finds no file at all in hunks without a header
    expect(parsePatchFiles(hunks).flatMap((patch) => patch.files)).toEqual([]);
    expect(parsed({ path: "src/my file.ts", status: "modified", patch: hunks })).toEqual([["src/my file.ts", "change", 1]]);
    expect(parsed({ path: "new/a.py", from: "old b/a.py", status: "renamed", patch: hunks })).toEqual([["new/a.py", "change", 1]]);
    expect(parsed({ path: "a.rs", status: "added", patch: "@@ -0,0 +1 @@\n+x" })).toEqual([["a.rs", "new", 1]]);
    expect(parsed({ path: "a.go", status: "removed", patch: "@@ -1 +0,0 @@\n-x" })).toEqual([["a.go", "deleted", 1]]);
  });

  it("is null without hunks", () => {
    expect(filePatch({ path: "logo.png", status: "added", patch: null })).toBeNull();
  });
});

describe("patchSides", () => {
  it("lists the lines of each side that the patch shows", () => {
    expect([...patchSides("@@ -3,2 +3,2 @@\n keep\n-old\n+new")].sort()).toEqual(["LEFT:3", "LEFT:4", "RIGHT:3", "RIGHT:4"]);
    expect(patchSides("").size).toBe(0);
  });
});

describe("Markdown", () => {
  const html = renderToString(
    createElement(Markdown, {
      text: [
        "Fixes **two** things, see [the docs](https://example.com/docs).",
        "- [x] done\n- [ ] open",
        "| a | b |\n| - | - |\n| 1 | 2 |",
        "<!-- template note -->",
        '<script>alert("x")</script>',
        "![shot](https://example.com/shot.png)",
        '<img width="320" alt="upload" src="https://github.com/user-attachments/assets/0a1b2c3d-0000-4000-8000-00000000abcd" />',
        "Thanks @ann-b, like #7 and Other/Repo#8. Not mail@example.com, @types/node, `@code #9` or [#10](https://example.com/x).",
      ].join("\n\n"),
    }),
  );
  const inRepo = (text: string) =>
    renderToString(createElement(MarkdownRepo, { value: "Org/App" }, createElement(Markdown, { text })));

  it("renders GitHub-flavoured markdown with links that open in a new tab", () => {
    expect(html).toContain("<strong>two</strong>");
    expect(html).toContain('<a href="https://example.com/docs" target="_blank" rel="noreferrer">the docs</a>');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain("<table>");
  });

  it("drops raw HTML except pictures", () => {
    expect(html).not.toContain("template note");
    expect(html).not.toContain("alert");
    expect(html).toMatch(/<img [^>]*src="https:\/\/example\.com\/shot\.png"[^>]*alt="shot"[^>]*referrerPolicy="no-referrer"/);
  });

  it("asks its own server for pictures uploaded to GitHub", () => {
    expect(html).toMatch(
      /<img [^>]*width="320"[^>]*src="\/api\/image\?url=https%3A%2F%2Fgithub\.com%2Fuser-attachments%2Fassets%2F0a1b2c3d-0000-4000-8000-00000000abcd"[^>]*alt="upload"/,
    );
  });

  it("links mentions and references, but not inside mail addresses, npm scopes, code or existing links", () => {
    const links = (rendered: string) => [...rendered.matchAll(/<a href="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map((match) => `${match[2]} ${match[1]}`);
    const text = "Thanks @ann-b, like #7 and Other/Repo#8. Not mail@example.com, @types/node, `@code #9` or [#10](https://example.com/x).";
    expect(links(inRepo(text))).toEqual([
      "@ann-b https://github.com/ann-b",
      "#7 https://github.com/Org/App/issues/7",
      "Other/Repo#8 https://github.com/Other/Repo/issues/8",
      "mail@example.com mailto:mail@example.com", // a mail link from the markdown itself, not a mention
      "#10 https://example.com/x",
    ]);
    // without a repo a bare number points nowhere, so it stays text
    expect(links(html)).not.toContain("#7 https://github.com/Org/App/issues/7");
    expect(html).toContain("like #7 and");
  });
});

describe("routes", () => {
  it("round-trips a pull request link and ignores everything else", () => {
    expect(parseRoute(pullHref("Org/my.app", 12))).toEqual({ slug: "Org/my.app", number: 12 });
    expect(parseRoute("")).toBeNull();
    expect(parseRoute("#/pull/Org/app/x")).toBeNull();
    expect(parseRoute("#/pull/Org/app/12/extra")).toBeNull();
  });
});

describe("PullPage", () => {
  const pull: PullDetail = {
    slug: "Org/App", number: 5, title: "Add the thing", url: "https://github.com/Org/App/pull/5", body: "Because.",
    state: "OPEN", isDraft: false, author: "ann", viewerIsAuthor: false, headRef: "thing", baseRef: "main", headSha: "f00",
    mergeable: "MERGEABLE", reviewDecision: "REVIEW_REQUIRED", checks: "FAILURE",
    checkRuns: [{ name: "unit tests", status: "completed", conclusion: "failure", url: "https://ci/1" }],
    additions: 2, deletions: 1, changedFiles: 3, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-03T00:00:00Z",
    comments: [{ author: "bob", body: "General remark", createdAt: "2026-01-02T00:00:00Z", url: "c1" }],
    reviews: [
      { author: "bob", body: "", state: "COMMENTED", createdAt: "2026-01-02T01:00:00Z", url: "r1" },
      { author: "cy", body: "", state: "APPROVED", createdAt: "2026-01-02T02:00:00Z", url: "r2" },
    ],
    threads: [
      { path: "src/a.ts", line: 2, side: "RIGHT", isResolved: false, comments: [{ author: "bob", body: "Rename this", createdAt: "2026-01-02T00:00:00Z", url: "t1" }] },
      { path: "src/a.ts", line: null, side: "RIGHT", isResolved: true, comments: [{ author: "bob", body: "Stale remark", createdAt: "2026-01-01T00:00:00Z", url: "t2" }] },
    ],
    files: [
      { path: "src/a.ts", status: "modified", additions: 2, deletions: 1, patch: "@@ -1,2 +1,3 @@\n first\n-second\n+second changed\n+third", url: "https://github.com/Org/App/pull/5/files#diff-a" },
      { path: "logo.png", status: "added", additions: 0, deletions: 0, patch: null, url: "https://github.com/Org/App/pull/5/files#diff-b" },
    ],
    mergeMethods: ["squash", "merge"],
  };

  /** The page as text-bearing HTML, without the comment markers React puts between text pieces. */
  const render = (data: PullDetail): string => {
    const client = new QueryClient();
    client.setQueryData(["pull", "org/app", 5], data);
    return renderToString(
      createElement(
        QueryClientProvider,
        { client },
        createElement(PullPage, { slug: "Org/App", number: 5, clonePath: "/r/app", now: Date.parse("2026-01-04T00:00:00Z") }),
      ),
    ).replaceAll("<!-- -->", "");
  };
  const missing = (html: string, texts: string[]) => texts.filter((text) => !html.includes(text));

  it("renders checks, conversation, actions and the diff with its threads", () => {
    const html = render(pull);
    expect(
      missing(html, [
        "Add the thing", "unit tests", "Because.", "General remark", "approved", "Side by side",
        "Rename this", "Stale remark", "Comments on earlier versions", "Comment on GitHub", "No text changes to show",
        "Approve", "Request changes", "Check out locally", "Squash and merge", "Showing the first 2 of 3 files",
      ]),
    ).toEqual([]);
    // the diff viewer draws its lines in the browser; here only its element and the thread
    // handed to it for line 2 of the new file can be seen
    expect(html).toMatch(/<diffs-container[^>]*>.*slot="annotation-additions-2".*Rename this.*<\/diffs-container>/s);
    // the empty "COMMENTED" review is only a container for line comments
    expect(html.includes("reviewed")).toBe(false);
  });

  it("offers no actions on a merged pull request and no review buttons to its author", () => {
    expect(render({ ...pull, state: "MERGED" }).includes("Leave a comment")).toBe(false);
    const own = render({ ...pull, viewerIsAuthor: true });
    expect(own.includes("Leave a comment")).toBe(true);
    expect(own.includes("Approve")).toBe(false);
  });
});

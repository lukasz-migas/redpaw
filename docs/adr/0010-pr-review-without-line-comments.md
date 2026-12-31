---
status: accepted
date: 2026-12-05
---

# Pull request review on one page

GitHub reviews well, but reading a pull request means clicking through several pages. redpaw shows
everything on one page (AI summary, checks, full diff, review threads) with PR-level actions:
comment, approve, request changes, merge, check out locally.

The original decision left inline writing to GitHub. Issue #261 adds pending comments on changed
lines in the full pull request diff and single-line replacements on added lines. Redpaw checks
the current head and original patch before writing. GitHub stores the pending review at the
displayed commit, and the viewer chooses Comment, Approve, or Request changes when submitting it.
Redpaw can continue an existing GitHub draft at that head. The file link opens GitHub for
unsupported positions, and drafts on an earlier head are managed on GitHub. Viewers can also
reply to, resolve, or reopen published threads as GitHub permits.

## Consequences

- The page is built (plan step 2). Diffs are drawn by `@pierre/diffs` (Apache-2.0, highlights with
  Shiki): syntax highlighting, unified or side-by-side, existing line comments under their lines.
  It replaced a small renderer of our own that had none of that. We chose it over
  `@git-diff-view/react` (lighter, GitHub look, highlight.js) because it does more that later steps
  can use: plain file rendering, line selection, loading full files to expand hidden context.
- The cost is weight: about 390 kB of script for the page plus one chunk per language, loaded only
  when a pull request is opened. The board does not load any of it.
- GitHub returns bare hunks per file, so the app adds the `diff --git` header the library needs.
  Hidden context is expanded from the full files, read from GitHub only once someone asks for it:
  both sides, at the commits the diff is between, up to 512 KB each, as highlighting them freezes
  the page for a moment. Before any line is shown the files are checked against the diff, since the
  wrong lines are worse than none. A file that is too large, not text or gone is left to GitHub.
- Highlighting runs on the main thread. If big pull requests feel slow, the library's worker pool
  is the next thing to try.
- Descriptions and comments are rendered as GitHub-flavoured markdown with `react-markdown` and
  `remark-gfm`. Raw HTML in them is dropped, except `<img>` tags, which become pictures.
- Mentions and `#12` or `owner/repo#12` references are linked by a small step of our own. It
  cannot check that the user or issue exists, as GitHub does, so any `@word` in plain text becomes
  a link. A reference links to the issue address, which GitHub forwards to the pull request.
- Pictures are shown. One uploaded to GitHub needs a login in a private repo, so the page asks the
  server (`/api/image`), which asks GitHub with the token and sends the browser on to the signed,
  short-lived address GitHub answers with. The route accepts GitHub upload addresses only, so the
  token goes nowhere else. Any other picture is loaded straight from its host, without a referrer;
  that host does see the request, the one place the page contacts a server other than GitHub.
- GitHub sends no diff for binary files and very large files; those show a link instead. At most
  300 files are loaded per pull request.
- Merging sends the head commit the page was showing, so GitHub refuses the merge if the branch
  moved in the meantime.
- Issues on the board link to GitHub. Superseded by ADR 0014: issues now open on their own page in the app.
- Each file's "Viewed" checkbox is GitHub's own mark (`markFileAsViewed`), not one kept in the
  browser, so it is shared with github.com and GitHub takes it back when the file changes. It is
  not recorded in the action history. Every file starts closed; "Expand all" opens them.
- The place in the changed files (file, line and which changes are shown) is kept in the browser,
  since GitHub has nothing for it: for the 50 pull requests read last, and only for the head commit
  it was saved at. The viewed marks decide over it: a file viewed since is not returned to.
- "Hide whitespace" changes the patch GitHub sent rather than diffing again: in each run of
  removed and added lines, the pairs at its start and end that differ only in whitespace are shown
  as unchanged. It catches re-indentation and trailing spaces, not every case `git diff -w` would.

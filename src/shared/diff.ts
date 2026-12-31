/** Parsing of unified diff hunks, as GitHub returns them per file of a pull request. */

import type { PullFile } from "./types.ts";

/**
 * A whole one-file patch from GitHub's bare hunks: the `diff --git` header a patch parser needs to
 * see a file, with the name it picks the syntax highlighting language from. Null when GitHub sent
 * no hunks.
 */
export function filePatch(file: Pick<PullFile, "path" | "from" | "status" | "patch">): string | null {
  if (!file.patch) return null;
  const from = file.from ?? file.path;
  return [
    `diff --git a/${from} b/${file.path}`,
    ...(file.status === "added" ? ["new file mode 100644"] : []),
    ...(file.status === "removed" ? ["deleted file mode 100644"] : []),
    `--- ${file.status === "added" ? "/dev/null" : `a/${from}`}`,
    `+++ ${file.status === "removed" ? "/dev/null" : `b/${file.path}`}`,
    file.patch,
  ].join("\n");
}

/** The lines a patch shows, as "LEFT:12" (old file) and "RIGHT:14" (new file) keys. */
export function patchSides(patch: string): Set<string> {
  const sides = new Set<string>();
  for (const line of parsePatch(patch)) {
    if (line.oldLine !== null) sides.add(`LEFT:${line.oldLine}`);
    if (line.newLine !== null) sides.add(`RIGHT:${line.newLine}`);
  }
  return sides;
}

export interface DiffLine {
  kind: "hunk" | "add" | "del" | "context";
  /** The line without its leading marker; for a hunk, the whole "@@ ... @@" header. */
  text: string;
  /** Line number in the old file; null for added lines and hunk headers. */
  oldLine: number | null;
  /** Line number in the new file; null for removed lines and hunk headers. */
  newLine: number | null;
}

/** Split a patch into lines and number them on both sides. */
export function parsePatch(patch: string): DiffLine[] {
  const lines: DiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  for (const raw of patch.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      lines.push({ kind: "hunk", text: raw, oldLine: null, newLine: null });
    } else if (raw.startsWith("+")) {
      lines.push({ kind: "add", text: raw.slice(1), oldLine: null, newLine });
      newLine += 1;
    } else if (raw.startsWith("-")) {
      lines.push({ kind: "del", text: raw.slice(1), oldLine, newLine: null });
      oldLine += 1;
    } else if (raw.startsWith(" ")) {
      lines.push({ kind: "context", text: raw.slice(1), oldLine, newLine });
      oldLine += 1;
      newLine += 1;
    }
    // anything else is "\ No newline at end of file" or a trailing empty string
  }
  return lines;
}

/** Check GitHub sent complete bare hunks before using their changed lines as review positions. */
export function completeReviewPatch({ patch, additions, deletions }: PullFile): boolean {
  if (!patch?.startsWith("@@ ") || additions + deletions === 0) return false;
  const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: |\r?$)/;
  const rows = patch.replace(/\n$/, "").split("\n");
  if (!rows.every((row) => /^[ +-]|^\\ No newline at end of file\r?$/.test(row) || hunkHeader.test(row))) return false;
  let oldEnd = 0;
  let newEnd = 0;
  let oldRemaining = 0;
  let newRemaining = 0;
  let added = 0;
  let removed = 0;
  for (const row of parsePatch(patch)) {
    if (row.kind === "hunk") {
      const hunk = hunkHeader.exec(row.text);
      if (!hunk || oldRemaining !== 0 || newRemaining !== 0) return false;
      const oldStart = Number(hunk[1]);
      const newStart = Number(hunk[3]);
      oldRemaining = Number(hunk[2] ?? 1);
      newRemaining = Number(hunk[4] ?? 1);
      if (oldStart < oldEnd || newStart < newEnd) return false;
      if ((oldRemaining && !oldStart) || (newRemaining && !newStart)) return false;
      oldEnd = oldStart + oldRemaining;
      newEnd = newStart + newRemaining;
      if (!Number.isSafeInteger(oldEnd) || !Number.isSafeInteger(newEnd)) return false;
    } else {
      if (row.oldLine !== null) oldRemaining -= 1;
      if (row.newLine !== null) newRemaining -= 1;
      if (oldRemaining < 0 || newRemaining < 0) return false;
      if (row.kind === "add") added += 1;
      if (row.kind === "del") removed += 1;
    }
  }
  return oldRemaining === 0 && newRemaining === 0 && added === additions && removed === deletions;
}

/**
 * Whether a patch is between these two texts: every line it shows is in them, at its number. Line
 * endings and a byte order mark, which do not survive every way of reading a file, are left out.
 */
export function patchFits(patch: string, before: string, after: string): boolean {
  const bare = (text: string) => text.replace(/^\uFEFF|\r$/g, "");
  const [old, now] = [before.split("\n"), after.split("\n")];
  return parsePatch(patch).every(
    ({ text, oldLine, newLine }) =>
      (oldLine === null || bare(old[oldLine - 1] ?? "") === bare(text)) &&
      (newLine === null || bare(now[newLine - 1] ?? "") === bare(text)),
  );
}

/**
 * A patch with changes that only touch whitespace shown as unchanged lines, like `git diff -w`
 * but without diffing again: in each run of removed and added lines, the pairs at its start and
 * end that are equal once all whitespace is dropped become context lines, with the new text. The
 * line counts of every hunk stay the same, so its header still holds.
 */
export function hideWhitespace(patch: string): string {
  const out: string[] = [];
  let removed: string[] = [];
  let added: string[] = [];
  const same = (a: string, b: string) => a.slice(1).replace(/\s+/g, "") === b.slice(1).replace(/\s+/g, "");
  // a run followed by "\ No newline at end of file" is left as it is: the marker belongs to its last
  // line only, and pairing that line would show the change of the final newline as no change
  const flush = (marked = false) => {
    if (marked) {
      out.push(...removed, ...added);
      removed = [];
      added = [];
      return;
    }
    let start = 0;
    while (start < removed.length && start < added.length && same(removed[start] ?? "", added[start] ?? "")) {
      start += 1;
    }
    let end = 0;
    while (
      end < removed.length - start &&
      end < added.length - start &&
      same(removed[removed.length - 1 - end] ?? "", added[added.length - 1 - end] ?? "")
    ) {
      end += 1;
    }
    const context = (line: string) => ` ${line.slice(1)}`;
    out.push(
      ...added.slice(0, start).map(context),
      ...removed.slice(start, removed.length - end),
      ...added.slice(start, added.length - end),
      ...added.slice(added.length - end).map(context),
    );
    removed = [];
    added = [];
  };
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) inHunk = true;
    // before the first hunk, "---" and "+++" name the files
    if (inHunk && line.startsWith("-")) removed.push(line);
    else if (inHunk && line.startsWith("+")) added.push(line);
    else {
      flush(inHunk && line.startsWith("\\"));
      out.push(line);
    }
  }
  flush();
  return out.join("\n");
}

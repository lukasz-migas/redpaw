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

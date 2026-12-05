/** Job logs as GitHub Actions writes them: cleaning, and cutting out the part around the failure. */

import type { LogLine } from "../shared/types.ts";

/** Every line starts with the time it was written, for example "2026-12-05T13:15:25.1857393Z ". */
const TIMESTAMP = /^\d{4}-\d\d-\d\dT[\d:.]+Z ?/;
/** Colour and cursor codes that tools print for a terminal. */
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
/** The line the runner writes when a step fails. */
const STEP_FAILED = /^##\[error\]Process completed with exit code/;
/** Markers the runner puts in front of a line: ##[group], ##[error], ##[warning], ... */
const MARKER = /^##\[[a-z]+\]/;
const ERROR_WORDS = /\b(?:errors?|failed|failures?|fail|exception|panicked|fatal|traceback)\b/i;
/** Counts of nothing, as in "3 passed; 0 failed", are not errors. */
const NOTHING_WRONG = /\b(?:0|no) (?:errors?|failed|failures?)\b/gi;

/** Split a raw log into lines without timestamps and colour codes. */
export function cleanLog(raw: string): string[] {
  return raw
    .replace(/^﻿/, "")
    .split(/\r?\n/)
    .map((line) => line.replace(TIMESTAMP, "").replace(ANSI, ""));
}

function looksLikeError(line: string): boolean {
  return (
    line.startsWith("##[error]") ||
    /^E\s/.test(line) || // pytest marks the lines of an error with a leading E
    ERROR_WORDS.test(line.replace(NOTHING_WRONG, ""))
  );
}

/**
 * The lines that lead up to the failure: they end at the first failed step (or the last error
 * the runner reported, or the end of the log), with error lines marked.
 */
export function logTail(lines: string[], size = 200): LogLine[] {
  let end = lines.findIndex((line) => STEP_FAILED.test(line));
  if (end < 0) end = lines.findLastIndex((line) => line.startsWith("##[error]"));
  if (end < 0) end = lines.length - 1;
  return lines
    .slice(Math.max(0, end + 1 - size), end + 1)
    .filter((line) => line !== "##[endgroup]")
    .map((line) => ({ text: line.replace(MARKER, ""), error: looksLikeError(line) }));
}

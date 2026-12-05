/** Job logs as GitHub Actions writes them: cleaning, and cutting out the part around the failure. */

import type { LogLine, StepLog, StepSummary } from "../shared/types.ts";

/** Every line starts with the time it was written, for example "2026-12-05T13:15:25.1857393Z ". */
const TIMESTAMP = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) ?/;
/** Colour and cursor codes that tools print for a terminal. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching the escape character is the point
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
/** The line the runner writes when a step fails. */
const STEP_FAILED = /^##\[error\]Process completed with exit code/;
/** Markers the runner puts in front of a line: ##[group], ##[error], ##[warning], ... */
const MARKER = /^##\[[a-z]+\]/;
const ERROR_WORDS = /\b(?:errors?|failed|failures?|fail|exception|panicked|fatal|traceback)\b/i;
/** Counts of nothing, as in "3 passed; 0 failed", are not errors. */
const NOTHING_WRONG = /\b(?:0|no) (?:errors?|failed|failures?)\b/gi;
/** Lines kept per step; a step that wrote more keeps its end, where a failure is. */
const STEP_LINES = 1000;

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

/** A raw line without its marker, flagged when it looks like an error. Null for lines not worth showing. */
function logLine(line: string): LogLine | null {
  if (line === "##[endgroup]") return null;
  return { text: line.replace(MARKER, ""), error: looksLikeError(line) };
}

/**
 * Cut a raw job log (timestamps included) into the steps of its job by the time each line was
 * written: a line belongs to the last step that had started by then, and a line without a time
 * to the step of the line before. GitHub gives step times to the second, so the lines a step
 * writes in the second the next one starts go to the next one.
 */
export function stepLogs(raw: string, steps: StepSummary[]): StepLog[] {
  const starts = steps
    .filter((step) => step.startedAt !== null)
    .map((step) => ({ number: step.number, at: Date.parse(step.startedAt as string) }))
    .sort((a, b) => a.at - b.at);
  if (starts.length === 0) return [];
  const byStep = new Map<number, LogLine[]>();
  let index = 0; // log lines are in time order, so the step only ever moves forward
  for (const rawLine of raw.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const stamp = TIMESTAMP.exec(rawLine);
    if (stamp) {
      const at = Math.floor(Date.parse(stamp[1] as string) / 1000) * 1000;
      while (index + 1 < starts.length && (starts[index + 1]?.at ?? Number.POSITIVE_INFINITY) <= at) index += 1;
    } else if (rawLine === "") {
      continue;
    }
    const line = logLine(rawLine.replace(TIMESTAMP, "").replace(ANSI, ""));
    if (!line) continue;
    const number = starts[index]?.number as number;
    const lines = byStep.get(number) ?? [];
    lines.push(line);
    byStep.set(number, lines);
  }
  return [...byStep].map(([number, lines]) => ({
    number,
    lines: lines.slice(-STEP_LINES),
    omitted: Math.max(0, lines.length - STEP_LINES),
  }));
}

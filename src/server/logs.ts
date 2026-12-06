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
 * Lines the runner writes first in a step: the header of a script or action ("##[group]Run ..."),
 * the start of a post step, and the start of "Complete job".
 */
const STEP_START =
  /^(?:##\[group\]Run |Post job cleanup\.$|Cleaning up orphan processes$|Evaluate and set job outputs$)/;
const SECOND = 1000;

/** A raw log line without its time and colour codes, with the time it was written. */
interface TimedLine {
  /** Milliseconds; a line without a time takes the time of the line before. */
  at: number;
  text: string;
}

function timedLines(raw: string): TimedLine[] {
  const lines: TimedLine[] = [];
  let at = Number.NEGATIVE_INFINITY;
  for (const rawLine of raw.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (rawLine === "") continue;
    const stamp = TIMESTAMP.exec(rawLine);
    if (stamp) at = Date.parse(stamp[1] as string);
    lines.push({ at, text: rawLine.replace(TIMESTAMP, "").replace(ANSI, "") });
  }
  return lines;
}

/**
 * Index of the first line of a step that started at `start` (a whole second, as GitHub gives
 * it), searching from `from`. The time alone is off by up to a second, so the cut snaps to a
 * line that starts a step: first one written in the step's start second, else the last one in
 * the second before (the start time may be rounded up). Without either, the first line written
 * at or after the start time.
 */
function stepStart(lines: TimedLine[], from: number, start: number): number {
  let byTime = lines.length;
  let before = -1;
  for (let i = from; i < lines.length; i += 1) {
    const line = lines[i] as TimedLine;
    if (line.at >= start + SECOND) break;
    if (line.at >= start && byTime === lines.length) byTime = i;
    if (!STEP_START.test(line.text)) continue;
    if (line.at >= start) return i;
    if (line.at >= start - SECOND) before = i;
  }
  return before >= 0 ? before : byTime;
}

/**
 * Cut a raw job log (timestamps included) into the steps of its job, using the start time of
 * each step and the lines the runner writes when a step starts (see `stepStart`).
 */
export function stepLogs(raw: string, steps: StepSummary[]): StepLog[] {
  const starts = steps
    // skipped steps write nothing, but can carry a start time that would take lines from others
    .filter((step) => step.startedAt !== null && step.conclusion !== "skipped")
    .map((step) => ({ number: step.number, at: Date.parse(step.startedAt as string) }))
    .sort((a, b) => a.at - b.at);
  if (starts.length === 0) return [];
  const lines = timedLines(raw);
  // the first step takes everything before the second one starts
  const firsts = [0];
  for (const step of starts.slice(1)) {
    // after the line that started the step before, which is itself a step start
    firsts.push(stepStart(lines, (firsts.at(-1) as number) + 1, step.at));
  }
  const logs: StepLog[] = [];
  starts.forEach((step, index) => {
    const own = lines
      .slice(firsts[index], firsts[index + 1] ?? lines.length)
      .map((line) => logLine(line.text))
      .filter((line) => line !== null);
    if (own.length === 0) return;
    logs.push({
      number: step.number,
      lines: own.slice(-STEP_LINES),
      omitted: Math.max(0, own.length - STEP_LINES),
    });
  });
  return logs;
}

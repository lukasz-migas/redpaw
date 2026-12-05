import type { TestReport } from "../../shared/types.ts";

/** Reads the results of one test tool out of a job log (ADR 0009, layer 2). */
export interface LogParser {
  name: string;
  /** Lines are already free of timestamps and colour codes. Null when the log is not from this tool. */
  parse(lines: string[]): TestReport | null;
}

/** The number in front of a word, as in "3 failed", or null when the text has no such count. */
export function count(text: string, word: string): number | null {
  const match = new RegExp(`(\\d+) ${word}\\b`).exec(text);
  return match ? Number(match[1]) : null;
}

/** Add up a count over several totals lines, for logs in which the tool ran more than once. */
export function sum(totals: string[], word: string): number {
  return totals.reduce((all, text) => all + (count(text, word) ?? 0), 0);
}

/**
 * Test results read from job logs. Adding a test tool means adding a file with a LogParser to
 * this folder and listing it in PARSERS.
 */

import type { TestReport } from "../../shared/types.ts";
import { cargo } from "./cargo.ts";
import { jest } from "./jest.ts";
import type { LogParser } from "./parser.ts";
import { pytest } from "./pytest.ts";
import { vitest } from "./vitest.ts";

export const PARSERS: readonly LogParser[] = [pytest, cargo, vitest, jest];

/** Every report the parsers find in a log; a job can run more than one test tool. */
export function parseTests(lines: string[]): TestReport[] {
  return PARSERS.flatMap((parser) => parser.parse(lines) ?? []);
}
